# CM5 parity

`codemirror-helix-cm5` treats Roberto Vidal's CM6 implementation in this repository
as its compatibility contract. The CM6 source is synced through
[upstream `d2e4a5f`](https://gitlab.com/_rvidal/codemirror-helix/-/commit/d2e4a5fa4a6cc8a25ccf04e3125a3ab5b22a24a1).
Roberto Vidal's [`codemirror5-helix`](https://www.npmjs.com/package/codemirror5-helix)
is a separate CM5 implementation.

CodeMirror 5 has no Lezer syntax tree, so these commands are unsupported:

- `Alt-o`: select parent syntax node
- `Alt-i`: shrink the syntax selection
- `Alt-n`: select next syntax sibling
- `Alt-p`: select previous syntax sibling

They do not change the document or selection and report an unsupported status. Bracket
matching uses text scanning; comments use CodeMirror 5's comment addon.
