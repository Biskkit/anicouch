'use strict';
// How subtitle files write on-screen text (signs, titles, sound effects). An official subtitle line that matches
// any of these is shown at the top of the screen as a sign, even while someone is talking. Add a regex when a
// show formats its signs differently. Tested against the text of one cue at a time, whitespace trimmed.
module.exports = [
  /^-[^-].*-$/,                       // -England, 1868-   -2 days later, London-
  /^\[.*\]$/,                         // [Sign text]
  /^(episode|chapter)\s+\d+/i,        // Episode 2: "A Letter from the Past"
  /^[A-Z][a-z]+$/,                    // one bare word with no punctuation: Wham, Menacing (spoken one-worders carry "!" or "...")
];
