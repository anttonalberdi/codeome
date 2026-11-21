const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../renderer/js/projects.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');

test('clone progress is wired to project cards and the main panel', () => {
  assert.match(source, /onCloneProgress\(/);
  assert.match(source, /onCloneDone\(/);
  assert.match(source, /cloneList\(\)/);
  assert.match(source.slice(source.indexOf('function card(dir)')), /P\.cloning\[dir\]/);
  assert.match(source.slice(source.indexOf('function renderClonePanel()'), source.indexOf('function card(dir)')), /P\.cloning\[dir\]/);
  assert.match(html, /id="clone-panel"/);
  const chooser = source.slice(source.indexOf('async function chooseProject()'), source.indexOf('P.moveIdeas ='));
  assert.doesNotMatch(chooser, /await codeome\.project\.clone/);
  assert.doesNotMatch(chooser, /clone-progress/);
  assert.match(chooser, /P\.open\(r\.dir/);
});
