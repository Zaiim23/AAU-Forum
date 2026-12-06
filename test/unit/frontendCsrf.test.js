'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repositoryRoot = path.resolve(__dirname, '../..');

function read(relativePath) {
  return fs.readFileSync(path.join(repositoryRoot, relativePath), 'utf8');
}

function stateChangingForms(source) {
  return source.match(/<form\b[^>]*method=["']POST["'][^>]*>[\s\S]*?<\/form>/gi) || [];
}

test('every existing POST form includes hidden _csrf token', () => {
  const viewsRoot = path.join(repositoryRoot, 'views');
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ejs')) files.push(full);
    }
  }
  walk(viewsRoot);

  let formCount = 0;
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const forms = stateChangingForms(source);
    for (const form of forms) {
      formCount += 1;
      assert.match(form, /name=["']_csrf["']/, `${file}: missing _csrf`);
      assert.match(form, /value=["']<%=\s*csrfToken\s*%>["']/, `${file}: missing csrfToken`);
    }
  }

  assert.ok(formCount >= 11, `expected POST forms to be covered, found ${formCount}`);
});

test('multipart forms include _csrf and JavaScript submits with X-CSRF-Token before Multer', () => {
  for (const file of ['views/createAcc.ejs', 'views/settings.ejs', 'views/createEvent.ejs']) {
    const source = read(file);
    const forms = source.match(/<form\b[^>]*enctype=["']multipart\/form-data["'][^>]*>[\s\S]*?<\/form>/gi) || [];
    assert.ok(forms.length >= 1, file);
    for (const form of forms) assert.match(form, /name=["']_csrf["']/, file);
  }

  const app = read('public/js/app.js');
  assert.match(app, /form\[enctype=["']multipart\/form-data["']\]/);
  assert.match(app, /new FormData\(form\)/);
  assert.match(app, /X-CSRF-Token/);
  assert.match(app, /event\.preventDefault\(\)/);
  assert.match(app, /_csrf/);
});

test('logout is a CSRF-protected POST, not a safe-method GET', () => {
  const routes = read('routes/noteRoutes.js');
  const settings = read('views/settings.ejs');
  assert.match(routes, /router\.post\(['"]\/logout['"],\s*noteController\.logout\)/);
  assert.doesNotMatch(routes, /router\.get\(['"]\/logout['"]/);
  assert.match(settings, /method=["']POST["'][\s\S]*action=["']\/logout["']|action=["']\/logout["'][\s\S]*method=["']POST["']/);
  assert.doesNotMatch(settings, /action=["']\/logout["'][^>]*method=["']GET["']/);
});
