import { timingSafeEqual } from "node:crypto";
import type { AppConfig } from "@/config/app.config";
import { buildTrainingContext } from "@/lib/ai/context";
import type { BotData } from "@/lib/bot/data";
import { e1rm } from "@/lib/domain/e1rm";
import { goalProgress } from "@/lib/domain/goals";
import { describeGoal, progressText } from "@/lib/domain/goalText";
import { localDate } from "@/lib/domain/split";
import { finishedBetween, freezeRules, weekStart, weeklyStreak } from "@/lib/domain/stats";
import { fromKg } from "@/lib/domain/units";
import { handleCommand, handleComponent, type BotReply, type Options } from "@/lib/bot/handlers";

/**
 * Link to the bot hub (creatorcee-prog/dashboard-app). The hub's dashboard
 * shows James's training summary and lets its owner chat with him through
 * /api/hub. One account only: HUB_USER_ID names whose data the hub sees.
 * The hub proves itself with `Authorization: Bearer <HUB_SECRET>`.
 */
export interface HubEnv {
  secret: string;
  userId: string;
}

export function hubEnvFromProcess(e: NodeJS.ProcessEnv = process.env): HubEnv {
  return { secret: e.HUB_SECRET ?? "", userId: e.HUB_USER_ID ?? "" };
}

/** Constant-time check of the hub's bearer token; false when the link isn't configured. */
export function hubAuthorized(header: string | null, env: HubEnv): boolean {
  if (!env.secret || !env.userId || !header) return false;
  const got = Buffer.from(header);
  const want = Buffer.from(`Bearer ${env.secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Small enough for a dashboard card; the full context is for /ask. */
const SUMMARY_TOKENS = 600;

/**
 * The hub's Fitness card: the same server-built facts James reads before
 * answering, so the card and his answers never disagree. null if
 * HUB_USER_ID doesn't match an account.
 */
export async function hubSummary(data: BotData, cfg: AppConfig, env: HubEnv, now: Date): Promise<{ coach: string; summary: string } | null> {
  const user = await data.getUserById(env.userId);
  if (!user) return null;
  return { coach: cfg.brand.botName, summary: await buildTrainingContext(data, user, cfg, now, SUMMARY_TOKENS) };
}

const DAY_MS = 86_400_000;
const r1 = (n: number) => Math.round(n * 10) / 10;

export interface HubStats {
  units: "lb" | "kg";
  date: string;
  today: { kind: "day" | "rest" | "no-split"; name: string | null; plan: { exercise: string; sets: number; reps: string }[] };
  inProgress: { day: string; sets: number } | null;
  week: { done: number; target: number };
  streakWeeks: number;
  totalSessions: number;
  lastSession: { date: string; day: string } | null;
  lifts: { name: string; e1rm: number; best: { weight: number; reps: number; date: string }; change8w: number | null; lastTrained: string }[];
  goals: { text: string; progress: string; pct: number; achieved: boolean; projected: string | null; deadline: string | null }[];
  bodyweight: { value: number; date: string; change4w: number | null } | null;
  food: { calories: number; protein: number | null; calorieTarget: number | null; proteinTarget: number | null; entries: number } | null;
}

/**
 * The same facts as hubSummary, as numbers, for the hub's own screens (Theta's Health page). Computed from the
 * database each time, in the account's units; null if HUB_USER_ID doesn't match an account. GET /api/hub?format=json.
 */
export async function hubStats(data: BotData, cfg: AppConfig, env: HubEnv, now: Date): Promise<HubStats | null> {
  const user = await data.getUserById(env.userId);
  if (!user) return null;
  const uid = user.id, unit = user.unit, w = (kg: number) => r1(fromKg(kg, unit));
  const day = localDate(now, user.timezone);
  const [today, split, exercises, sessions, sets, goals, bodyweight, food] = await Promise.all([
    data.getToday(uid, now), data.getActiveSplit(uid), data.listExercises(uid), data.listSessions(uid), data.listSets(uid),
    data.listGoals(uid), data.listBodyweight(uid), data.nutritionOn ? data.nutritionOn(uid, day) : Promise.resolve(null),
  ]);
  const name = new Map(exercises.map((e) => [e.id, e.name]));
  const dayName = new Map((split?.days ?? []).map((d) => [d.id, d.name]));
  const target = cfg.dashboard.weeklyTarget;
  const open = sessions.find((s) => !s.finishedAt);
  const finished = sessions.filter((s) => s.finishedAt).sort((a, b) => b.startedAt.localeCompare(a.startedAt));

  // Lifts: best e1RM in the last 8 weeks against the 8 weeks before, most recently trained first.
  const work = sets.filter((s) => !s.isWarmup && s.reps > 0 && s.reps <= cfg.prs.maxRepsForE1rm && Date.parse(s.createdAt) <= now.getTime());
  const cut = now.getTime() - 56 * DAY_MS, cut2 = now.getTime() - 112 * DAY_MS;
  const byLift = new Map<string, typeof work>();
  for (const s of work) byLift.set(s.exerciseId, [...(byLift.get(s.exerciseId) ?? []), s]);
  const lifts = [...byLift.entries()].flatMap(([id, xs]) => {
    const recent = xs.filter((s) => Date.parse(s.createdAt) >= cut);
    if (!recent.length) return [];
    const best = recent.reduce((a, s) => (e1rm(s.weightKg, s.reps, cfg.prs.formula) > e1rm(a.weightKg, a.reps, cfg.prs.formula) ? s : a));
    const before = xs.filter((s) => Date.parse(s.createdAt) >= cut2 && Date.parse(s.createdAt) < cut);
    const prev = before.length ? Math.max(...before.map((s) => e1rm(s.weightKg, s.reps, cfg.prs.formula))) : null;
    const now1 = e1rm(best.weightKg, best.reps, cfg.prs.formula);
    const last = recent.reduce((a, s) => (s.createdAt > a ? s.createdAt : a), "");
    return [{ name: name.get(id) ?? "?", e1rm: w(now1), best: { weight: w(best.weightKg), reps: best.reps, date: localDate(new Date(best.createdAt), user.timezone) },
      change8w: prev == null ? null : w(now1 - prev), lastTrained: localDate(new Date(last), user.timezone) }];
  }).sort((a, b) => b.lastTrained.localeCompare(a.lastTrained)).slice(0, 8);

  let bw: HubStats["bodyweight"] = null;
  if (bodyweight.length) {
    const last = bodyweight[bodyweight.length - 1];
    const monthAgo = new Date(Date.parse(last.date) - 28 * DAY_MS).toISOString().slice(0, 10);
    const base = [...bodyweight].reverse().find((b) => b.date <= monthAgo);
    bw = { value: w(last.weightKg), date: last.date, change4w: base ? w(last.weightKg - base.weightKg) : null };
  }
  return {
    units: unit,
    date: day,
    today: today.kind === "day"
      ? { kind: "day", name: today.day.name, plan: [...today.day.exercises].sort((a, b) => a.order - b.order).map((x) => ({ exercise: name.get(x.exerciseId) ?? "?", sets: x.targetSets, reps: String(x.repRange) })) }
      : { kind: today.kind, name: null, plan: [] },
    inProgress: open ? { day: dayName.get(open.splitDayId ?? "") ?? "Freestyle", sets: sets.filter((s) => s.sessionId === open.id && !s.isWarmup).length } : null,
    week: { done: finishedBetween(sessions, weekStart(now, cfg.split.weekStartsOn), new Date(now.getTime() + 1)).length, target },
    streakWeeks: weeklyStreak(sessions, now, cfg.split.weekStartsOn, target, freezeRules(cfg)),
    totalSessions: finished.length,
    lastSession: finished.length ? { date: localDate(new Date(finished[0].startedAt), user.timezone), day: dayName.get(finished[0].splitDayId ?? "") ?? "Workout" } : null,
    lifts,
    goals: goals.map((g) => {
      const p = goalProgress(g, sets, sessions, now, cfg);
      return { text: describeGoal(g, g.exerciseId ? name.get(g.exerciseId) ?? null : null, unit), progress: progressText(g, p, unit), pct: Math.round(p.pct * 100) / 100,
        achieved: p.achieved, projected: p.projectedDate, deadline: g.deadline ?? null };
    }),
    bodyweight: bw,
    food: food && food.entries ? { calories: food.calories, protein: food.proteinG == null ? null : r1(food.proteinG), calorieTarget: food.calorieTarget, proteinTarget: food.proteinTarget, entries: food.entries } : food && (food.calorieTarget || food.proteinTarget) ? { calories: 0, protein: null, calorieTarget: food.calorieTarget, proteinTarget: food.proteinTarget, entries: 0 } : null,
  };
}

/**
 * Workout commands from the hub ("James, log bench 185 4x8"), run by the
 * same handlers as the Discord bot, for the one linked account. The hub
 * shows the reply and turns its buttons (Confirm, which lift, Same again,
 * Undo) into its own; pressing one comes back here as a component.
 * Only training commands: nothing social, nothing that posts to Discord.
 */
export const HUB_COMMANDS = new Set(["today", "log", "undo", "done", "skip", "lift", "streak", "goal", "bodyweight", "plates", "rest", "help"]);
const HUB_COMPONENTS = /^(lc|lp|lx|undo|again|skip)(:|$)/;

/** The bot's data, with "who is this Discord user?" answered by HUB_USER_ID. */
export function hubBotData(data: BotData, env: HubEnv): BotData {
  return new Proxy(data, {
    get(target, prop, receiver) {
      if (prop === "findUser") return () => target.getUserById(env.userId);
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

export interface HubCommandInput {
  command?: string;
  options?: Options;
  component?: string;
  values?: string[];
}

export async function hubCommand(data: BotData, cfg: AppConfig, env: HubEnv, now: Date, appUrl: string, input: HubCommandInput): Promise<BotReply> {
  const ctx = { data: hubBotData(data, env), cfg, now, discordUserId: `hub:${env.userId}`, appUrl };
  if (input.component !== undefined) {
    if (!HUB_COMPONENTS.test(input.component)) return { content: "That button isn't available from the hub." };
    return handleComponent(ctx, input.component, Array.isArray(input.values) ? input.values.map(String).slice(0, 5) : []);
  }
  const name = String(input.command ?? "");
  if (!HUB_COMMANDS.has(name)) return { content: `/${name} isn't available from the hub.` };
  const opts: Options = {};
  for (const [k, v] of Object.entries(input.options ?? {})) {
    if (["string", "number", "boolean"].includes(typeof v)) opts[k] = typeof v === "string" ? v.slice(0, 200) : v;
  }
  return handleCommand(ctx, name, opts);
}
