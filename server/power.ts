import os from 'node:os';
import type { PowerProfileInfo, RenderPlanTier } from './types.ts';

const VALID_PLANS = new Set<RenderPlanTier>(['auto', 'free', 'starter', 'standard', 'pro']);

export function normalizePlanTier(raw: unknown): RenderPlanTier {
  const s = String(raw || '')
    .trim()
    .toLowerCase() as RenderPlanTier;
  return VALID_PLANS.has(s) ? s : 'auto';
}

export function detectSystemRamMb(): number {
  return Math.max(256, Math.round(os.totalmem() / (1024 * 1024)));
}

export function resolveEffectiveTier(
  requestedPlan: RenderPlanTier,
  opts: { isRenderEnv?: boolean; systemRamMb?: number; envRenderPlan?: string } = {}
): Exclude<RenderPlanTier, 'auto'> {
  if (requestedPlan !== 'auto') {
    return requestedPlan;
  }

  const envPlan = (opts.envRenderPlan ?? process.env.RENDER_PLAN ?? '').trim().toLowerCase();
  if (envPlan === 'free' || envPlan === 'starter' || envPlan === 'standard' || envPlan === 'pro') {
    return envPlan;
  }

  const isRenderEnv = opts.isRenderEnv ?? Boolean(process.env.RENDER);
  const ramMb = opts.systemRamMb ?? detectSystemRamMb();

  if (isRenderEnv && ramMb <= 650) return 'free';
  if (ramMb >= 3500) return 'pro';
  if (ramMb >= 1800) return 'standard';
  if (ramMb >= 900) return 'starter';
  return 'free';
}

export function resolvePowerProfile(
  requestedPlan: RenderPlanTier = 'auto',
  opts: {
    isRenderEnv?: boolean;
    systemRamMb?: number;
    envRenderPlan?: string;
    envMaxConcurrency?: number;
  } = {}
): PowerProfileInfo {
  const plan = normalizePlanTier(requestedPlan);
  const isRenderEnv = opts.isRenderEnv ?? Boolean(process.env.RENDER);
  const systemRamMb = opts.systemRamMb ?? detectSystemRamMb();
  const effectivePlan = resolveEffectiveTier(plan, {
    isRenderEnv,
    systemRamMb,
    envRenderPlan: opts.envRenderPlan,
  });

  const profiles: Record<
    Exclude<RenderPlanTier, 'auto'>,
    Omit<PowerProfileInfo, 'plan' | 'effectivePlan' | 'systemRamMb'>
  > = {
    free: {
      label: 'Render Gratuit (512 Mo)',
      ramLimitMb: 512,
      maxConcurrency: 4,
      recommendedConcurrency: 3,
      recommendedDelayMs: 350,
      memoryGcThresholdMb: 200,
      memoryCircuitBreakerMb: 380,
      supabaseBatchSize: 25,
      sqliteCacheKb: 2000,
    },
    starter: {
      label: 'Render Starter (512 Mo – 1 Go)',
      ramLimitMb: 1024,
      maxConcurrency: 8,
      recommendedConcurrency: 5,
      recommendedDelayMs: 200,
      memoryGcThresholdMb: 350,
      memoryCircuitBreakerMb: 720,
      supabaseBatchSize: 50,
      sqliteCacheKb: 4000,
    },
    standard: {
      label: 'Render Standard (2 Go)',
      ramLimitMb: 2048,
      maxConcurrency: 20,
      recommendedConcurrency: 10,
      recommendedDelayMs: 100,
      memoryGcThresholdMb: 900,
      memoryCircuitBreakerMb: 1550,
      supabaseBatchSize: 100,
      sqliteCacheKb: 16000,
    },
    pro: {
      label: 'Render Pro / Haute puissance (4 Go+)',
      ramLimitMb: Math.max(4096, systemRamMb),
      maxConcurrency: 50,
      recommendedConcurrency: 24,
      recommendedDelayMs: 0,
      memoryGcThresholdMb: 1800,
      memoryCircuitBreakerMb: 3200,
      supabaseBatchSize: 200,
      sqliteCacheKb: 32000,
    },
  };

  const base = profiles[effectivePlan];
  const envMaxRaw =
    opts.envMaxConcurrency !== undefined
      ? opts.envMaxConcurrency
      : parseInt(process.env.RENDER_MAX_CONCURRENCY || '', 10);

  // Only clamp or raise maxConcurrency from env if explicitly set and plan is 'auto'
  let maxConcurrency = base.maxConcurrency;
  if (plan === 'auto' && Number.isFinite(envMaxRaw) && envMaxRaw > 0) {
    maxConcurrency = Math.max(1, Math.min(100, envMaxRaw));
  }

  return {
    plan,
    effectivePlan,
    systemRamMb,
    ...base,
    maxConcurrency,
    recommendedConcurrency: Math.min(base.recommendedConcurrency, maxConcurrency),
  };
}

export function clampAutopilotSettings(
  input: {
    interval_seconds?: number;
    concurrency?: number;
    delay_ms?: number;
    power_plan?: RenderPlanTier;
  },
  opts: { isRenderEnv?: boolean; systemRamMb?: number } = {}
): {
  power_plan: RenderPlanTier;
  interval_seconds: number;
  concurrency: number;
  delay_ms: number;
  profile: PowerProfileInfo;
} {
  const power_plan = normalizePlanTier(input.power_plan);
  const profile = resolvePowerProfile(power_plan, opts);
  const rawInterval = Number(input.interval_seconds);
  const interval_seconds = Number.isFinite(rawInterval)
    ? Math.max(0.1, Math.min(86_400, Math.round(rawInterval * 10) / 10))
    : 3600;
  const rawConc = Number(input.concurrency);
  const concurrency = Number.isFinite(rawConc)
    ? Math.max(1, Math.min(profile.maxConcurrency, Math.round(rawConc)))
    : profile.recommendedConcurrency;
  const rawDelay = Number(input.delay_ms);
  const delay_ms = Number.isFinite(rawDelay)
    ? Math.max(0, Math.min(10_000, Math.round(rawDelay)))
    : profile.recommendedDelayMs;

  return {
    power_plan,
    interval_seconds,
    concurrency,
    delay_ms,
    profile,
  };
}
