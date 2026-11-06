import assert from 'node:assert/strict';
import { cleanCommentBody } from '../dist/pr-renderer.js';

// The three original defects: multiline code, attributed strong, invisible wrappers.
const multiline = 'Use `x` and `<div class="a">\n  [y](url)<!-- literal --></div>` here';
assert.equal(cleanCommentBody(multiline), multiline);
assert.equal(cleanCommentBody('<strong title="Keep fixing">Autopilot</strong>'), '**Autopilot**');
assert.equal(cleanCommentBody('A <relative-time datetime="x">2026</relative-time> B',
  undefined, 'A 2026 B'), 'A 2026 B');
assert.equal(cleanCommentBody('<center>\n<img src="badge.svg">\n</center>', undefined, ''), '');
assert.equal(cleanCommentBody('<x-wrap>\nHello\n</x-wrap>', undefined, 'Hello'), 'Hello');

// Review findings A–E. These must work even when rendered HTML is unavailable.
assert.equal(cleanCommentBody('See <span title="`">use `a <b>literal</b>`</span>'),
  'See use `a <b>literal</b>`');
assert.equal(cleanCommentBody('See <span title="` > value">use `a <b>literal</b>`</span>'),
  'See use `a <b>literal</b>`');
assert.equal(cleanCommentBody('a<code class="x"> b </code>c'), 'a `b` c');
assert.equal(cleanCommentBody('a<code class="x"> </code>b'), 'a b');
assert.equal(cleanCommentBody('<ul><li class="a">one</li><li class="b">two</li></ul>'),
  '- one\n- two');
assert.equal(cleanCommentBody('Status: <i class="fa fa-check"></i> done'), 'Status:  done');
for (const quote of ['> Intro\nUse `a\n> [x](url)`', '> > Intro\nUse `a\n> > [x](url)`']) {
  assert.equal(cleanCommentBody(quote), quote);
}

// Nearby boundaries and existing bot cleanup must retain their behavior.
for (const code of ['Use ``a ` [x](url)\n b`` here',
  '- item\n  - nested\n    ~~~md\n    [x](url)\n    ~~~',
  '```html\n<!-- literal -->\n\n<span>literal</span>\n```',
  'Code: `\nCopilot uses AI. Check for mistakes.\nkeep` please']) {
  assert.equal(cleanCommentBody(code), code);
}
assert.equal(cleanCommentBody('Use `start\n  <div>x</div>\n  end`'), 'Use `start\n  x\n  end`');
assert.equal(cleanCommentBody('Use `before\n  <!-- hidden -->\n  after` here'),
  'Use `before\n\n  after` here');
assert.equal(cleanCommentBody('<pre>reads `SELECT version ... LIMIT\n1`, next</pre>'),
  'reads `SELECT version ... LIMIT 1`, next');
assert.equal(cleanCommentBody('<strong title="a > b">hello</strong>'), '**hello**');
assert.equal(cleanCommentBody('<b>Heads up'), 'Heads up');
assert.equal(cleanCommentBody('`🐞 Bugs (2)` `📘 Rules (2)`'), '');
assert.equal(cleanCommentBody('Keep.\nComment `@coderabbitai` to help'), 'Keep.');
assert.equal(cleanCommentBody('literal \\<center> keep'), 'literal \\<center> keep');

console.log('PASS — original defects and review regressions');
