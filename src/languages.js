// What language a release plays in: the flags stream addons put on it ("🇬🇧 / 🇮🇹"), and its audio tracks' labels.

// ISO 639-2 code -> [the other codes files use for it, flags (country codes)].
const LANGUAGES = {
  eng: ['en', 'gb us au ca'], spa: ['es', 'es mx ar co'], por: ['pt', 'pt br'], fra: ['fr fre', 'fr'], deu: ['de ger', 'de at'],
  ita: ['it', 'it'], rus: ['ru', 'ru'], ukr: ['uk', 'ua'], pol: ['pl', 'pl'], ces: ['cs cze', 'cz'], slk: ['sk slo', 'sk'],
  hun: ['hu', 'hu'], ron: ['ro rum', 'ro'], bul: ['bg', 'bg'], srp: ['sr', 'rs'], hrv: ['hr', 'hr'], slv: ['sl', 'si'],
  ell: ['el gre', 'gr'], tur: ['tr', 'tr'], nld: ['nl dut', 'nl'], dan: ['da', 'dk'], fin: ['fi', 'fi'], swe: ['sv', 'se'],
  nor: ['no nob nno', 'no'], lit: ['lt', 'lt'], lav: ['lv', 'lv'], est: ['et', 'ee'], jpn: ['ja', 'jp'], kor: ['ko', 'kr'],
  zho: ['zh chi cmn yue', 'cn tw hk'], hin: ['hi', 'in'], tam: ['ta', ''], tel: ['te', ''], ara: ['ar', 'sa ae eg'], heb: ['he', 'il'],
  fas: ['fa per', 'ir'], tha: ['th', 'th'], vie: ['vi', 'vn'], ind: ['id', 'id'], msa: ['ms may', 'my'],
};

const byCode = new Map();
const byFlag = new Map();
for (const [id, [codes, flags]] of Object.entries(LANGUAGES)) {
  for (const c of [id, ...codes.split(' ')]) byCode.set(c, id);
  for (const f of flags.split(' ').filter(Boolean)) byFlag.set(f, id);
}

/** "en", "eng" and "en-US" are all "eng". Null for no label, "und" and anything unknown. */
export function languageOf(code) {
  return byCode.get(String(code || '').trim().toLowerCase().split(/[-_]/)[0]) || null;
}

/** The languages a release's flags stand for. Empty when it has none, which usually means English or not known. */
export function flaggedLanguages(text) {
  const out = new Set();
  for (const [flag] of String(text || '').matchAll(/[\u{1F1E6}-\u{1F1FF}]{2}/gu)) {
    const lang = byFlag.get([...flag].map((c) => String.fromCharCode(c.codePointAt(0) - 0x1F1E6 + 97)).join(''));
    if (lang) out.add(lang);
  }
  return out;
}

/** Flagged, and only with languages other than `want`. */
export function isForeign(text, want) {
  const langs = flaggedLanguages(text);
  const lang = languageOf(want || 'eng');
  return !!lang && langs.size > 0 && !langs.has(lang);
}

/**
 * Whether the audio that would play is likely another language than `want`: every track is labelled as one, or the
 * unlabelled tracks could be one going by the release's flags (an "ITA ENG" file that doesn't say which track is
 * which). A track labelled `want` settles it, and without labels or flags there's nothing to go by.
 */
export function likelyForeignAudio(audio, text, want) {
  const lang = languageOf(want || 'eng');
  if (!lang || !audio?.length) return false;
  const labels = audio.map((s) => languageOf(s.tags?.language || s.tags?.LANGUAGE));
  if (labels.includes(lang)) return false;
  if (!labels.includes(null)) return true;
  return isForeign(text, want) || (audio.length > 1 && flaggedLanguages(text).size > 1);
}
