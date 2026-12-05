// Suggestion engine for the romanized Telugu keyboard demo.
//
// Runs in the browser and in Node (the evaluation replays held-out comments
// through this same file), has no dependencies, and never touches the
// network: the page hands it the precomputed entries.
//
// One idea carries everything: each romanized spelling points at the Telugu
// word behind it (its identity). Spellings that share an identity are
// variants of one word, so
//   - variation is never "corrected": chala and chaala are both right;
//   - the strip offers three different words, not three spellings of one;
//   - a typist's habits (dh for ద, ee for ీ) learned on some words pick the
//     variant to offer for words they have not typed yet.

// Entry layout, as written by scripts/build_demo_data.py:
//   [word, f, identity, flags, habits, next?]
// flags: first letter is the language tag (t Telugu, e English, a ambiguous),
//        x = offensive (never suggested), u = spelling not licensed for the
//        identity by the nannaya grammar (kept out of variant groups),
//        m = the identity is a model guess no native-script writer has
//        written: almost always a typo that three people happened to make
//        (bagunshi). Shown in script when typed, never suggested.
// habits: one letter per habit this spelling gives evidence for; upper case
//        means the marked form (dh, th, ee, aa, oo), lower case the plain one.

// How far each habit carries from one word to another. dh, ee and aa were
// measured on authors who wrote both words of a pair
// (results/style_consistency.json); th and oo are not measured yet and get
// the cautious weight.
export const HABIT_WEIGHT = { d: 1.0, e: 1.0, a: 0.4, t: 0.5, o: 0.5 };

export const HABIT_LABEL = {
  d: { letter: "ద", marked: "dh", plain: "d" },
  t: { letter: "త", marked: "th", plain: "t" },
  e: { letter: "ీ", marked: "ee", plain: "i" },
  a: { letter: "ా", marked: "aa", plain: "a" },
  o: { letter: "ూ", marked: "oo", plain: "u" },
};

const CONTEXT_BOOST = 40;   // a word the previous word predicts outranks an equally common stranger
const SCAN_LIMIT = 60000;   // entries looked at for one prefix
const SHORTLIST = 400;      // most common words kept per short prefix
const UNSURE = 0.2;         // chosen on the development split (results/keyboard_eval_dev_unsure*.json)
const COMMON = 12;          // most common words kept as the next-word fallback
const MIN_PREFIX = 2;       // one letter says too little to guess a word from
const PINNED = 50;          // a spelling the typist chose for this very word beats any habit
const PERSONAL_P = Math.pow(1.15, 150 - 255);   // weight of a word only this typist uses

// AOSP frequency class: 255 is probability 1, each step down divides by 1.15.
const probability = (f) => Math.pow(1.15, f - 255);

export class Engine {
  // style: remember the spelling a typist chose for a word (what any
  //   keyboard with a personal dictionary does);
  // habits: carry their spelling habits over to words they have not typed;
  // context: use the previous word; identity: group spellings by Telugu word.
  // unsure: when two spellings of one word score within this ratio of each
  //   other, the keyboard cannot tell which one this typist writes, and
  //   shows both instead of guessing (0 = always show one).
  constructor({ style = true, habits = true, context = true, identity = true,
                unsure = UNSURE } = {}) {
    this.options = { style, habits, context, identity, unsure };
    this.byWord = new Map();
    this.groups = new Map();     // identity -> [entry, ...]
    this.sorted = [];            // entries by word, for prefix ranges
    this.dirty = false;
    this.shortlists = new Map(); // prefix -> its most common words
    this.profile = {};           // habit code -> { marked, plain }
    this.used = {};              // word -> times this typist has written it
    this.personal = new Map();   // their words the vocabulary does not hold
    this.common = [];            // the most common words, best first
  }

  // ---------------------------------------------------------------- data

  add(rows) {
    for (const row of rows) {
      // the sixth field is the list of next words, or, for a spelling
      // that is a slip, the word that was meant
      const [word, f, identity, flags, habits, extra] = row;
      if (this.byWord.has(word)) continue;
      const entry = {
        word, f, p: probability(f), identity, habits,
        tag: flags[0],
        offensive: flags.includes("x"),
        licensed: !flags.includes("u"),
        attested: !flags.includes("m"),
        next: Array.isArray(extra) ? extra : [],
        fix: typeof extra === "string" ? extra : "",
      };
      if (entry.f > 0 && entry.attested && !entry.offensive) this._noteCommon(entry);
      this.byWord.set(word, entry);
      this.sorted.push(entry);
      if (entry.licensed && entry.attested && entry.tag !== "e" && !entry.offensive) {
        let group = this.groups.get(identity);
        if (!group) this.groups.set(identity, (group = []));
        group.push(entry);
      }
    }
    this.dirty = true;
    this.shortlists.clear();
  }

  // The few most common words overall: what the strip falls back on after
  // a word the vocabulary has no followers for.
  _noteCommon(entry) {
    const list = this.common;
    if (list.length === COMMON && entry.f <= list[list.length - 1].f) return;
    list.push(entry);
    list.sort((a, b) => b.f - a.f);
    if (list.length > COMMON) list.pop();
  }

  _prefixRange(prefix) {
    if (this.dirty) {
      this.sorted.sort((a, b) => (a.word < b.word ? -1 : a.word > b.word ? 1 : 0));
      this.dirty = false;
    }
    const list = this.sorted;
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].word < prefix) lo = mid + 1; else hi = mid;
    }
    let end = lo;
    while (end < list.length && end - lo < SCAN_LIMIT && list[end].word.startsWith(prefix)) end++;
    return [lo, end];
  }

  // The words worth scoring for a prefix. A short prefix matches tens of
  // thousands of words, and no style or context factor can lift a word
  // from far down that list into three slots, so short prefixes keep only
  // their SHORTLIST most common words, computed once.
  _shortlist(prefix) {
    const cached = this.shortlists.get(prefix);
    if (cached) return cached;
    const [lo, end] = this._prefixRange(prefix);
    let list = [];
    for (let i = lo; i < end; i++) {
      const entry = this.sorted[i];
      if (entry.attested && !entry.offensive) list.push(entry);
    }
    if (list.length > SHORTLIST) {
      list.sort((a, b) => b.p - a.p);
      list = list.slice(0, SHORTLIST);
    }
    if (prefix.length <= 3) this.shortlists.set(prefix, list);
    return list;
  }

  // --------------------------------------------------------------- style

  // Record what one typed word shows: the typist's spelling of this word
  // (the strongest evidence there is, and it wins from then on) and the
  // habits that spelling shares with other words.
  learn(word) {
    word = word.toLowerCase();
    this.used[word] = (this.used[word] || 0) + 1;
    const entry = this.byWord.get(word);
    if (!entry) return this._remember(word);
    if (!entry.licensed || !entry.attested) return;
    for (const code of entry.habits) {
      const key = code.toLowerCase();
      const seen = this.profile[key] || (this.profile[key] = { marked: 0, plain: 0 });
      if (code === key) seen.plain++; else seen.marked++;
    }
  }

  // A word of the typist's own (a name, a rare form): it joins their
  // personal dictionary and can be suggested back to them, and only to them.
  _remember(word) {
    if (word.length < 2 || this.personal.has(word)) return;
    this.personal.set(word, {
      word, f: 0, p: PERSONAL_P, identity: "", habits: "", tag: "?",
      offensive: false, licensed: false, attested: true, next: [],
    });
  }

  resetProfile() { this.profile = {}; this.used = {}; this.personal.clear(); }

  // What the typist has taught the keyboard, as plain data to store.
  exportProfile() { return { profile: this.profile, used: this.used }; }
  importProfile(saved) {
    this.resetProfile();
    this.profile = (saved && saved.profile) || {};
    this.used = (saved && saved.used) || {};
    for (const word of Object.keys(this.used)) {
      if (!this.byWord.has(word)) this._remember(word);
    }
  }

  // How well a spelling fits the typist: 1 with no evidence, above 1 when it
  // matches their habits, below 1 when it goes against them.
  styleFit(entry) {
    if (!this.options.style) return 1;
    // a spelling the typist has used themselves, more so the more they use it
    const times = this.used[entry.word] || 0;
    let fit = times ? PINNED * (1 + Math.log2(times)) : 1;
    if (!this.options.habits) return fit;
    for (const code of entry.habits) {
      const key = code.toLowerCase();
      const seen = this.profile[key];
      if (!seen) continue;
      const total = seen.marked + seen.plain;
      const agree = code === key ? seen.plain : seen.marked;
      // Laplace-smoothed share, rescaled so that no evidence gives 1
      const share = (agree + 1) / (total + 2);
      fit *= Math.pow(2 * share, HABIT_WEIGHT[key] ?? 0.5);
    }
    return fit;
  }

  // The variant of this word the typist would most likely write.
  inYourSpelling(entry) {
    if (!this.options.identity) return entry;
    const group = entry.licensed && entry.tag !== "e" ? this.groups.get(entry.identity) : null;
    if (!group) return entry;
    let best = entry, bestScore = entry.p * this.styleFit(entry);
    for (const other of group) {
      const score = other.p * this.styleFit(other);
      if (score > bestScore) { best = other; bestScore = score; }
    }
    return best;
  }

  // Every attested spelling of the word behind `word`, with its share.
  variants(word) {
    const entry = this.byWord.get(word.toLowerCase());
    if (!entry) return [];
    const group = (entry.licensed && this.groups.get(entry.identity)) || [entry];
    const total = group.reduce((sum, e) => sum + e.p, 0);
    return group
      .map((e) => ({ word: e.word, share: e.p / total, fit: this.styleFit(e) }))
      .sort((a, b) => b.share - a.share);
  }

  // --------------------------------------------------------- suggestions

  // Up to `slots` suggestions for the word being typed. Empty prefix means
  // the typist just finished a word: suggest what comes next.
  suggest(prefix, previous = "", slots = 3) {
    prefix = prefix.toLowerCase();
    let prev = this.options.context ? this.byWord.get(previous.toLowerCase()) : null;
    // after a slip, what follows the word that was meant
    if (prev && prev.fix) prev = this.byWord.get(prev.fix) || prev;
    const followers = new Map();
    if (prev) prev.next.forEach((w, rank) => followers.set(w, rank));

    const scored = [];
    if (prefix !== "" && prefix.length < MIN_PREFIX) return [];
    const consider = (entry, boost) => {
      if (entry.offensive || !entry.attested) return;
      scored.push({ entry, score: entry.p * this.styleFit(entry) * boost });
    };

    if (prefix === "") {
      const offered = new Set();
      const offer = (entry, score) => {
        if (!entry || !entry.attested || entry.offensive) return;
        const yours = this.inYourSpelling(entry);
        if (offered.has(yours)) return;        // two followers, one word
        offered.add(yours);
        scored.push({ entry: yours, score });
      };
      // the dictionary lists followers best first; keep that order
      for (const [word, rank] of followers) offer(this.byWord.get(word), 1 / (rank + 1));
      // a word with too few followers of its own: fill up with the most
      // common words, which follow nearly anything (lo, ki, ga, anna)
      if (previous && this.options.context) {
        this.common.forEach((entry, rank) => {
          if (entry.word !== previous.toLowerCase()) offer(entry, 0.001 / (rank + 1));
        });
      }
    } else {
      const seen = new Set();
      const add = (entry) => {
        if (!entry || seen.has(entry) || !entry.word.startsWith(prefix)) return;
        seen.add(entry);
        consider(entry, followers.has(entry.word) ? CONTEXT_BOOST : 1);
      };
      for (const entry of this._shortlist(prefix)) add(entry);
      // words the shortlist can miss but context or the typist's own
      // choices can lift into the strip
      for (const word of followers.keys()) add(this.byWord.get(word));
      if (this.options.style) {
        for (const word of Object.keys(this.used)) {
          add(this.byWord.get(word) || this.personal.get(word));
        }
      }
    }
    scored.sort((a, b) => b.score - a.score);

    // One slot per word: later variants of an identity already shown are
    // dropped, so the strip never spends two slots on chala and chaala.
    // The exception is a close call: with no sign of which spelling this
    // typist uses, the runner-up spelling is shown too.
    const out = [], shown = new Map();
    for (const { entry, score } of scored) {
      const key = this.options.identity && entry.identity ? entry.identity : "w:" + entry.word;
      const first = shown.get(key);
      if (first) {
        const close = this.options.unsure > 0 && !first.second &&
          score >= this.options.unsure * first.score;
        if (!close) continue;
        first.second = true;
      } else {
        shown.set(key, { score, second: false });
      }
      out.push(entry);
      if (out.length === slots) break;
    }
    return out;
  }

  // A finished word nobody writes: offer the nearest word people do write.
  // Returned as a suggestion only; the page never rewrites what was typed.
  correction(word) {
    word = word.toLowerCase();
    const typed = this.byWord.get(word);
    if (typed && typed.attested) return null;
    // a slip the vocabulary knows: the word it stands for, in the
    // spelling this typist would use (the most common one by default)
    if (typed && typed.fix) {
      const meant = this.byWord.get(typed.fix);
      if (meant && meant.attested && !meant.offensive) return this.inYourSpelling(meant);
    }
    if (word.length < 4) return null;
    const letters = "abcdefghijklmnopqrstuvwxyz";
    let best = null, bestScore = 0;
    const tryWord = (cand) => {
      const entry = this.byWord.get(cand);
      if (!entry || entry.offensive || !entry.attested) return;
      const score = entry.p * this.styleFit(entry);
      if (score > bestScore) { best = entry; bestScore = score; }
    };
    for (let i = 0; i <= word.length; i++) {
      const head = word.slice(0, i), tail = word.slice(i);
      if (tail) tryWord(head + tail.slice(1));                                     // extra letter
      if (tail.length > 1) tryWord(head + tail[1] + tail[0] + tail.slice(2));      // swapped pair
      for (const c of letters) {
        if (tail) tryWord(head + c + tail.slice(1));                               // wrong letter
        tryWord(head + c + tail);                                                  // missing letter
      }
    }
    // only words common enough that a slip toward them is the likely story
    return best && best.f >= 150 ? this.inYourSpelling(best) : null;
  }

  // ------------------------------------------------------- Telugu script

  // { text, source }: source is "identity" for a known word, "rules" for a
  // letter-by-letter guess at a word the vocabulary does not hold.
  toTelugu(word) {
    const entry = this.byWord.get(word.toLowerCase());
    if (entry) return { text: entry.identity, source: "identity", tag: entry.tag };
    return { text: fallbackTelugu(word.toLowerCase()), source: "rules", tag: "?" };
  }
}

// ------------------------------------------------------------------------
// Fallback for unknown words: a plain greedy reading of the letters. It is
// deliberately simple (short vowels unless doubled, dental t/d) and the page
// marks its output as a guess. Known words never come through here.

const CONSONANTS = [
  ["ksh", "క్ష"], ["chh", "ఛ"], ["tth", "త్థ"], ["ddh", "ద్ధ"],
  ["kh", "ఖ"], ["gh", "ఘ"], ["ch", "చ"], ["jh", "ఝ"], ["th", "త"], ["dh", "ద"],
  ["ph", "ఫ"], ["bh", "భ"], ["sh", "ష"],
  ["k", "క"], ["g", "గ"], ["c", "క"], ["j", "జ"], ["t", "ట"], ["d", "డ"],
  ["n", "న"], ["p", "ప"], ["f", "ఫ"], ["b", "బ"], ["m", "మ"], ["y", "య"],
  ["r", "ర"], ["l", "ల"], ["v", "వ"], ["w", "వ"], ["s", "స"], ["h", "హ"],
  ["z", "జ"], ["q", "క"], ["x", "క్స"],
].sort((a, b) => b[0].length - a[0].length);

const VOWELS = [
  ["aa", "ఆ", "ా"], ["ai", "ఐ", "ై"], ["au", "ఔ", "ౌ"], ["ou", "ఔ", "ౌ"],
  ["ee", "ఈ", "ీ"], ["ii", "ఈ", "ీ"], ["oo", "ఊ", "ూ"], ["uu", "ఊ", "ూ"],
  ["a", "అ", ""], ["i", "ఇ", "ి"], ["u", "ఉ", "ు"], ["e", "ఎ", "ె"], ["o", "ఒ", "ొ"],
];

export function fallbackTelugu(word) {
  let out = "", i = 0, afterConsonant = false;
  while (i < word.length) {
    const rest = word.slice(i);
    const vowel = VOWELS.find((v) => rest.startsWith(v[0]));
    if (vowel) {
      out += afterConsonant ? vowel[2] : vowel[1];
      afterConsonant = false;
      i += vowel[0].length;
      continue;
    }
    // n or m before a stop is the anusvara: undhi -> ఉంది
    if (!afterConsonant && out && /^[nm][kgcjtdpb]/.test(rest)) {
      out += "ం";
      i += 1;
      continue;
    }
    const cons = CONSONANTS.find((c) => rest.startsWith(c[0]));
    if (cons) {
      if (afterConsonant) out += "్";
      out += cons[1];
      afterConsonant = true;
      i += cons[0].length;
      continue;
    }
    if (afterConsonant) out += "్";
    afterConsonant = false;
    out += word[i++];
  }
  if (afterConsonant) out += "్";
  return out;
}
