// This campaign invites families once, even when they visit several course
// pages. All other tracked campaigns retain their configured click behavior.
export const WINTER_ACCOUNT = 'b276dc9c-3dd2-4f2a-8347-8b988f68e3c4';
export const WINTER_SCENARIO = '85d6d97e-bebb-4f37-9c89-cf8880064978';
export const WINTER_QUIET = '90d17435-6119-46b7-b357-8e6772781901';
const refs = new Set(['lp','lp-exam','lp-daily','lp-eiken','flyer','gbp'].map(s=>'winter-2026-'+s));
export function isWinterCampaignRoute(ref: string | null | undefined, scenario: string | null | undefined): boolean {
  return !!ref && refs.has(ref) && scenario === WINTER_SCENARIO;
}
export function isWinterSingleRunEntry(ref: string | null | undefined, account: string | null | undefined, scenario: string | null | undefined): boolean {
  return account === WINTER_ACCOUNT && isWinterCampaignRoute(ref,scenario);
}
