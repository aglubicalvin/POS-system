import { initials } from '../brand/side-menu.js';
import { mounted } from '../brand/brand-bar.js';
import { el, fill } from '../shared/dom.js';
import { answered, isUnsure, LOST_ENTRY } from '../shared/parts.js';
import { createConnection } from './connection.js';
import { contractPage } from './contract.js';
import { contractsPage } from './contracts.js';
import { customerPage, customersPage } from './customers.js';
import { showMenu, startMenuButton } from './menu.js';
import { newContractPage } from './new-contract.js';
import { payrollPage } from './payroll.js';
import { settingsPage } from './settings.js';

/**
 * The office pages: for managers and admins, in any browser. They talk to the shop's
 * database as the person who signed in, so the database itself decides who may do what.
 * The till server only hands out these files and says where the database is.
 */

const ID = /^[0-9a-f-]{36}$/;
/** '#contract/<id>' opens contractPage(app, id). `admin`: said up front, and refused by the database too. */
const PAGES = {
  contracts: { title: 'Hire purchase', show: contractsPage },
  contract: { title: 'Contract', show: contractPage, id: ID },
  new: { title: 'New contract', show: newContractPage, admin: true },
  payroll: { title: 'Payroll deductions', show: payrollPage },
  customers: { title: 'Customers', show: customersPage },
  customer: { title: 'Customer', show: customerPage, id: new RegExp(`^new$|${ID.source}`) },
  settings: { title: 'Settings', show: settingsPage, admin: true },
};
const HOME = 'contracts';

const $ = (id) => document.getElementById(id);
const [login, office, content, message, problem] = ['login-view', 'office-view', 'office-content', 'office-message', 'login-error'].map($);

/** @type {import('./connection.js').OfficeConnection} */
let connection;
let showing = 0;
/** A form went away before anybody knew whether its entry was saved, and nobody was told yet. */
let lost = false;

/** A page takes its dialogs with it, but not an entry that nobody knows the end of. */
function leave() {
  showing += 1;
  lost ||= isUnsure();
  for (const dialog of document.querySelectorAll('dialog')) dialog.remove();
}

/** Nothing that was on the page stays there once somebody has signed out. */
function showLogin(why = '') {
  leave();
  content.replaceChildren();
  $('till-menu').replaceChildren();
  message.textContent = '';
  avatar('');
  office.hidden = true;
  login.hidden = false;
  problem.textContent = lost ? `${why} ${LOST_ENTRY}` : why;
  $('login-email').focus();
}

function avatar(name) {
  const box = document.querySelector('.brand-avatar');
  if (box) [box.textContent, box.title] = [name && initials(name), name];
}

/** Shows the page the address names, with what the database says now. */
async function show(note = '') {
  leave();
  const mine = showing;
  const person = connection.person();
  if (!person) {
    const why = connection.idle() ? 'You were signed out after 15 minutes without use.' : '';
    void connection.signOut();
    return showLogin(why);
  }
  const [asked, id] = location.hash.slice(1).split('/');
  const name = Object.hasOwn(PAGES, asked) ? asked : HOME;
  const page = PAGES[name];
  const app = {
    connection, person,
    reload: (text = '') => void show(text),
    go(hash, text = '') {
      history.pushState(null, '', `#${hash}`);
      void show(text);
    },
    fail: (error) => mine === showing && failed(error),
  };
  login.hidden = true;
  office.hidden = false;
  avatar(person.name);
  document.title = `${page.title} · Office`;
  showMenu($('till-menu'), { person, current: name, signOut });
  message.textContent = lost ? `${note} ${LOST_ENTRY}`.trim() : note;
  lost = false;
  content.replaceChildren(el('p', { class: 'till-muted' }, 'Loading…'));
  try {
    if (page.admin && person.role !== 'admin') throw new Error('Only an admin can open this page.');
    if (page.id && !page.id.test(id ?? '')) throw new Error(`This ${name} does not exist.`);
    // What is being saved right now may belong on this page. Without it, somebody enters it again.
    await answered();
    if (mine !== showing) return;
    const nodes = await page.show(app, id);
    if (mine !== showing) return;
    fill(content, nodes);
    const heading = content.querySelector('h1');
    heading?.setAttribute('tabindex', '-1');
    heading?.focus();
  } catch (error) {
    app.fail(error);
  }
}

function failed(error) {
  if (error.signedOut) return showLogin(error.message);
  content.replaceChildren(
    el('h1', null, 'This did not work'), el('p', { role: 'alert' }, error.message),
    el('div', { class: 'office-buttons' }, el('button', { type: 'button', onclick: () => show() }, 'Try again'), el('a', { href: `#${HOME}` }, 'All contracts')));
}

async function signOut() {
  showLogin('You are signed out.');
  await connection.signOut();
}

async function signIn(event) {
  event.preventDefault();
  const [email, password] = [$('login-email'), $('login-password')];
  const button = login.querySelector('button[type=submit]');
  problem.textContent = '';
  if (!email.value.trim() || !password.value) {
    problem.textContent = 'Enter your e-mail and password.';
    return;
  }
  button.disabled = true;
  try {
    await connection.signIn(email.value, password.value);
    email.value = '';
    await show();
  } catch (error) {
    problem.textContent = error.message;
  } finally {
    password.value = '';
    button.disabled = false;
  }
}

/** Signs out a page that nobody uses. A PC that was asleep is checked when it wakes up. */
function watchUse() {
  for (const kind of ['pointerdown', 'keydown']) document.addEventListener(kind, () => connection.used(), true);
  const check = () => !office.hidden && !connection.person() && void show();
  setInterval(check, 10_000);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('pageshow', (event) => event.persisted && void show());
}

async function start() {
  const answer = await fetch('/office/connection.json', { cache: 'no-store' }).catch(() => null);
  const settings = await answer?.json().catch(() => null);
  if (!answer?.ok || !settings) {
    showLogin(settings?.error ?? 'The till server does not answer. Try again in a moment.');
    login.querySelector('button[type=submit]').disabled = true;
    return;
  }
  connection = createConnection({ ...settings, fetch: window.fetch.bind(window), storage: sessionStorage });
  if (!isSecureContext) {
    $('login-note').hidden = false;
    $('login-note').textContent = 'Better on the server PC: this page came over the shop network without protection.';
  }
  $('login-form').addEventListener('submit', signIn);
  window.addEventListener('hashchange', () => show());
  // The browser asks first, before the page goes together with an entry like that.
  window.addEventListener('beforeunload', (event) => isUnsure() && event.preventDefault());
  watchUse();
  await show();
}

mounted.then(() => {
  const button = document.querySelector('.brand-menu-button');
  if (button) startMenuButton(button, $('till-menu'));
  avatar(connection?.person()?.name ?? '');
});
void start();
