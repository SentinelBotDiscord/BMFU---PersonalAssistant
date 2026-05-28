// src/automod/engine.js — drop into sentinel-bot/src/automod/
// Loads automod_rules from Supabase, evaluates every messageCreate event,
// applies the configured action, and logs every violation.

import { PermissionsBitField } from "discord.js";
import { supabase } from "../supabase.js";

const INVITE_RE = /(?:discord\.gg|discord(?:app)?\.com\/invite)\/[a-z0-9-]+/i;
const URL_RE = /\bhttps?:\/\/([^\s/]+)/gi;

// In-memory rule cache + spam tracker
const ruleCache = new Map(); // guildId -> { rules, expires }
const spamWindows = new Map(); // `${guildId}:${userId}` -> [timestamps]
const joinWindows = new Map(); // guildId -> [timestamps]

async function getRules(guildId) {
  const hit = ruleCache.get(guildId);
  if (hit && hit.expires > Date.now()) return hit.rules;
  const { data, error } = await supabase
    .from("automod_rules")
    .select("*")
    .eq("guild_id", guildId)
    .eq("enabled", true);
  if (error) {
    console.error("[automod] failed to load rules:", error.message);
    return [];
  }
  ruleCache.set(guildId, { rules: data ?? [], expires: Date.now() + 30_000 });
  return data ?? [];
}

export function invalidateRuleCache(guildId) {
  ruleCache.delete(guildId);
}

function isExempt(rule, message) {
  if (rule.exempt_channel_ids?.includes(message.channel.id)) return true;
  if (
    rule.exempt_role_ids?.length &&
    message.member?.roles.cache.some((r) => rule.exempt_role_ids.includes(r.id))
  )
    return true;
  if (message.member?.permissions.has(PermissionsBitField.Flags.ManageMessages)) return true;
  return false;
}

function evaluateRule(rule, message) {
  const content = message.content ?? "";
  const cfg = rule.config ?? {};
  switch (rule.rule_type) {
    case "invites":
      return INVITE_RE.test(content);
    case "mentions": {
      const total =
        (message.mentions.users?.size ?? 0) + (message.mentions.roles?.size ?? 0);
      return total > Number(cfg.max_mentions ?? 5);
    }
    case "caps": {
      const minLen = Number(cfg.min_length ?? 10);
      if (content.length < minLen) return false;
      const letters = content.replace(/[^a-zA-Z]/g, "");
      if (letters.length < minLen) return false;
      const upper = letters.replace(/[^A-Z]/g, "").length;
      return (upper / letters.length) * 100 >= Number(cfg.percent ?? 70);
    }
    case "links": {
      const allow = (cfg.allowlist ?? []).map((s) => s.toLowerCase());
      const matches = [...content.matchAll(URL_RE)];
      if (matches.length === 0) return false;
      return matches.some((m) => !allow.some((a) => m[1].toLowerCase().includes(a)));
    }
    case "words": {
      for (const raw of cfg.words ?? []) {
        if (typeof raw !== "string") continue;
        if (raw.startsWith("/")) {
          try {
            const re = new RegExp(raw.slice(1), "i");
            if (re.test(content)) return true;
          } catch {
            /* invalid regex */
          }
        } else if (content.toLowerCase().includes(raw.toLowerCase())) {
          return true;
        }
      }
      return false;
    }
    case "spam": {
      const key = `${message.guild.id}:${message.author.id}`;
      const win = spamWindows.get(key) ?? [];
      const cutoff = Date.now() - Number(cfg.window_seconds ?? 5) * 1000;
      const recent = win.filter((t) => t > cutoff);
      recent.push(Date.now());
      spamWindows.set(key, recent);
      return recent.length > Number(cfg.message_count ?? 5);
    }
    default:
      return false;
  }
}

async function applyAction(rule, message) {
  const reason = `Automod: ${rule.name}`;
  try {
    if (message.deletable) await message.delete().catch(() => {});
    const member = message.member;
    switch (rule.action) {
      case "warn":
        await message.author.send(`⚠️ Your message was removed in **${message.guild.name}** (${rule.name}).`).catch(() => {});
        break;
      case "timeout":
        if (member?.moderatable)
          await member.timeout((rule.action_duration_seconds ?? 600) * 1000, reason);
        break;
      case "kick":
        if (member?.kickable) await member.kick(reason);
        break;
      case "ban":
        if (member?.bannable) await member.ban({ reason });
        break;
    }
  } catch (e) {
    console.error("[automod] action failed:", e.message);
  }
}

async function logViolation(rule, message) {
  await supabase.from("automod_violations").insert({
    guild_id: message.guild.id,
    rule_id: rule.id,
    rule_type: rule.rule_type,
    user_id: message.author.id,
    username: message.author.username,
    channel_id: message.channel.id,
    message_excerpt: (message.content ?? "").slice(0, 200),
    action_taken: rule.action,
  });
}

export async function handleMessage(message) {
  if (!message.guild || message.author.bot) return;
  const rules = await getRules(message.guild.id);
  for (const rule of rules) {
    if (rule.rule_type === "raid") continue;
    if (isExempt(rule, message)) continue;
    if (!evaluateRule(rule, message)) continue;
    await applyAction(rule, message);
    await logViolation(rule, message);
    break; // one rule per message
  }
}

// Raid protection — call from guildMemberAdd
export async function handleJoin(member) {
  const rules = await getRules(member.guild.id);
  const raid = rules.find((r) => r.rule_type === "raid");
  if (!raid) return;
  const cfg = raid.config ?? {};
  const cutoff = Date.now() - Number(cfg.join_window_seconds ?? 10) * 1000;
  const win = (joinWindows.get(member.guild.id) ?? []).filter((t) => t > cutoff);
  win.push(Date.now());
  joinWindows.set(member.guild.id, win);
  if (win.length < Number(cfg.join_count ?? 10)) return;

  // Trigger raid mode: log + apply configured action to the joining member
  await supabase.from("automod_violations").insert({
    guild_id: member.guild.id,
    rule_id: raid.id,
    rule_type: "raid",
    user_id: member.id,
    username: member.user.username,
    message_excerpt: `Join spike: ${win.length} in ${cfg.join_window_seconds ?? 10}s`,
    action_taken: raid.action,
  });
  try {
    if (raid.action === "kick" && member.kickable) await member.kick("Automod: raid protection");
    if (raid.action === "ban" && member.bannable) await member.ban({ reason: "Automod: raid protection" });
    if (raid.action === "timeout" && member.moderatable)
      await member.timeout((raid.action_duration_seconds ?? 600) * 1000, "Automod: raid protection");
  } catch (e) {
    console.error("[automod] raid action failed:", e.message);
  }
}
