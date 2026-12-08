import { grooveProviders, instrumentRealizers, SOUNDBOX_BALANCE_POLICIES, TASTE_PROFILES } from './arrangement-seam-core.js';
import { listArrangementPresets } from './idiom-realizers.js';

export {
  GenericGrooveAndHarmonyProvider, GenericInstrumentIdiomRealizer, GrooveProviderRegistry, InstrumentRealizerRegistry,
  grooveProviders, instrumentRealizers, resolveSoundboxBalancePolicy, resolveTasteProfile, soundboxBalancePolicySchema,
  soundboxRoleBalance, soundboxRoleBalanceSchema, SOUNDBOX_BALANCE_POLICIES, TASTE_PROFILES, tasteProfileSchema,
} from './arrangement-seam-core.js';
export type {
  GrooveAndHarmonyProvider, GrooveGrid, InstrumentIdiomRealizer, RealizerInput, SectionContext,
  SoundboxBalancePolicy, SoundboxRoleBalance, TasteProfile, VoicingPlan,
} from './arrangement-seam-core.js';

export function listAvailableSeams() {
  return {
    taste_profiles: Object.values(TASTE_PROFILES),
    groove_providers: grooveProviders.list().map(({ provider_id, supported_meters }) => ({ provider_id, ...(supported_meters ? { supported_meters } : {}) })),
    instrument_realizers: instrumentRealizers.list().map(({ realizer_id, supported_roles, supported_meters }) => ({ realizer_id, supported_roles, ...(supported_meters ? { supported_meters } : {}) })),
    // Keep the V3.0 discovery response stable. Setup and calibration accept band_glued explicitly.
    balance_policies: ['default_balanced', 'folk_intimate', 'orchestral_wide']
      .map((policyId) => SOUNDBOX_BALANCE_POLICIES[policyId]!),
    arrangement_presets: listArrangementPresets(),
  };
}
