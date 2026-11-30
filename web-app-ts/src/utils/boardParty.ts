import { normalizeCharacterName, resolveCharacterImageUrl } from '../services/characterSupabase';

export type TimelinePartyMember = {
  name: string;
  star: number;
  level: number;
  rank: number;
  connectRank?: number;
};

export type BoardDetailPartyMember = {
  name: string;
  star: number | null;
  level: number | null;
  rank: number | null;
  connectRank: number | null;
  imagePath: string | null;
};

export function isTimelinePartyMember(value: unknown): value is TimelinePartyMember {
  if (!value || typeof value !== 'object') return false;
  const member = value as Partial<TimelinePartyMember>;
  return typeof member.name === 'string'
    && Number.isInteger(member.star)
    && Number.isInteger(member.level)
    && Number.isInteger(member.rank)
    && (member.connectRank === undefined || Number.isInteger(member.connectRank));
}

export function resolveBoardDetailPartyMembers(party: unknown): BoardDetailPartyMember[] {
  if (!Array.isArray(party)) return [];

  return party.flatMap((member) => {
    if (isTimelinePartyMember(member)) {
      return [{
        name: normalizeCharacterName(member.name),
        star: member.star,
        level: member.level,
        rank: member.rank,
        connectRank: member.connectRank ?? null,
        imagePath: resolveCharacterImageUrl(member.name)
      }];
    }

    if (typeof member !== 'string' || !member.trim()) return [];
    const text = member.trim();
    const match = text.match(/^(.*?)\s+★(\d+)\s+Lv(\d+)\s+RANK(\d+)(?:\s+コネクトRANK(\d+))?$/i);
    const name = normalizeCharacterName(match ? match[1] : text);
    return [{
      name,
      star: match ? Number(match[2]) : null,
      level: match ? Number(match[3]) : null,
      rank: match ? Number(match[4]) : null,
      connectRank: match?.[5] ? Number(match[5]) : null,
      imagePath: resolveCharacterImageUrl(name)
    }];
  });
}

export function isFiveCharacterParty(value: unknown): value is string[] {
  return Array.isArray(value) && value.length === 5
    && value.every((name: unknown) => typeof name === 'string' && name !== '' && name === name.trim())
    && new Set(value).size === 5;
}

export function normalizeBossNameForCompare(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\s\u3000]/g, '').trim().toLowerCase() : '';
}

export function resolveFormationBossIndex(bossName: string, bossNames: string[]): number | null {
  const key = normalizeBossNameForCompare(bossName);
  if (!key) return null;
  const matches = bossNames.flatMap((name, i) => normalizeBossNameForCompare(name) === key ? [i + 1] : []);
  return matches.length === 1 ? matches[0] : null;
}

export function parseFormationDamage(value: unknown): number | null {
  const text = typeof value === 'string' ? value.trim() : '';
  const number = typeof value === 'number' ? value
    : /^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/.test(text) ? Number(text.replace(/,/g, '')) : NaN;
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}
