# Typefaces of the operator page

Three font files, unmodified, each under the SIL Open Font License 1.1 (the licence texts are beside them). They are served by
`ui/app/server.js` at `/fonts/…` because the page's content policy allows no other origin; nothing else in this folder is served.

| File | Typeface | Upstream | Commit / Release | Upstream path | SHA-256 |
|---|---|---|---|---|---|
| `InterVariable.woff2` | Inter v4.1 (variable weight) | `https://github.com/rsms/inter` | `v4.1` (`Inter-4.1.zip` SHA-256 `9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e`) | `web/InterVariable.woff2` (in `Inter-4.1.zip`) | `693b77d4f32ee9b8bfc995589b5fad5e99adf2832738661f5402f9978429a8e3` |
| `SpaceGrotesk-wght.woff2` | Space Grotesk (variable weight) | `https://github.com/floriankarsten/space-grotesk` | `03507d024a01282884232081fc6011c09ff4e849` | `fonts/woff2/SpaceGrotesk[wght].woff2` | `8e085aa438094f11487a836652edd5c054fa6a96f63fc7c282105ee3a4b08c07` |
| `JetBrainsMono-wght.woff2` | JetBrains Mono (variable weight) | `https://github.com/JetBrains/JetBrainsMono` | `19371302b95d218af43299bce79ddbddd0bc364d` | `fonts/webfonts/JetBrainsMono[wght].woff2` | `31ec365b93e4bad6f202ce23352a56d01ca4462b2afc782ed2cf6fa42ca9ac0e` |

Licence texts: `Inter-OFL.txt` (Copyright (c) 2016 The Inter Project Authors; SHA-256 `262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a`),
`SpaceGrotesk-OFL.txt` (Copyright 2020 The Space Grotesk Project Authors) and `JetBrainsMono-OFL.txt`
(Copyright 2020 The JetBrains Mono Project Authors), copied from the same release and commits. Only the file names were changed
(the brackets removed on Space Grotesk and JetBrains Mono); the font data is byte for byte the upstream file.

All three are listed in `THIRD-PARTY-NOTICES.md` at the repository root.
