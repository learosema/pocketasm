// about.js - what Help → About shows: the version (a TrunkVer, see js/version.js) in readable parts.

export const REPO = 'https://github.com/learosema/pocketasm';

/**
 * { version, channel } -> { name, version, dateLabel, date, copy }: the version without the CI run, and the day in it (UTC).
 * A local copy has no date.
 */
export function aboutVersion({ version, channel }, lang = 'en-GB') {
  const m = /^(\d{4})(\d\d)(\d\d)\d{6}\.0\.0-g[0-9a-f]+/.exec(version);
  if (!m) return { name: 'PocketASM', version: 'Local copy', dateLabel: '', date: '', copy: 'PocketASM (local copy)' };
  const date = new Date(Date.UTC(+m[1], m[2] - 1, +m[3])).toLocaleDateString(lang, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const dev = channel === 'dev', name = dev ? 'PocketASM (DEV)' : 'PocketASM';
  return { name, version: m[0], dateLabel: dev ? 'Built' : 'Released', date, copy: `${name} ${version}` };
}
