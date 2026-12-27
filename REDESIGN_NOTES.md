# Till UI redesign: Phase 0 compatibility notes

Sections 1 to 7 are a survey of the till as it was before the redesign (`main` at `660892d`). The sections after them describe what the redesign added.

## 1. Stack and versions

| Item | Found |
| --- | --- |
| Framework | **None.** Plain HTML, CSS and a vanilla ES module (`src/ui/static/app.js`, 1321 lines). |
| Server | Node `node:http`, `src/ui/server.ts`. `serveStatic` serves any file in `src/ui/static/` at `/<name>` with MIME types for `.html`, `.js`, `.css`, `.png` and `.svg`. |
| Runtime | Node 26.3.1, which runs `.ts` files directly. |
| TypeScript | 7.0.2 (`tsc --noEmit`). It covers `src`, `tests` and `scripts`. `app.js` is untyped JavaScript and is not typechecked. |
| React / Next / Vite | Not present. |
| Tailwind | Not present: no config file and no `@theme`. |
| shadcn/ui | Not present: no `components.json`. |
| Radix and other UI libraries | None. |
| Icon library | None. Icons are text characters: `&minus;`, `+` and `&times;`. |
| State management | One module-level `state` object in `app.js`. The DOM is re-rendered with `innerHTML`. |
| Forms | Native `<form>` and `<dialog>` elements, plus `prompt()`, `alert()` and `confirm()` in several flows. |
| Router | None. Login, pairing and the till are `<section>`s switched with the `hidden` attribute. Every other screen is a `<dialog>`. |
| `motion` / `framer-motion` | Not installed. |
| Path aliases, `cn()` | None, and there is no bundler to resolve them. |
| Global CSS | `src/ui/static/app.css` (284 lines). It uses hard-coded hex colours and **no CSS custom properties**. |
| Theme tokens | Written only as prose in `DESIGN.md` §2. Nothing in code holds them. |
| Dark mode | None. There is no class and no `prefers-color-scheme` rule. |
| Fonts | `system-ui, sans-serif`. There is no webfont, which keeps the till working offline. |

Dev dependencies (`package.json`): `@playwright/test ^1.65.2`, `@types/node ^26.6.4`, `@types/pg`, `pg`, `typescript ^7.0.2` and `vitest ^5.0.3`. The project has **no runtime dependencies**.

### What this means for the brief

The brief assumes React, Tailwind and shadcn. The till has none of these, so several of the brief's tools do not fit as written:

- **21st.dev components** are React, Tailwind and Radix components. They cannot be installed into this till without adding React, a bundler and Tailwind. That would be a second architecture and would break "only the look changes". The proposal is to use them **as visual references only** and rebuild each look in plain HTML and CSS. Each one will be marked "needs adapting" in Phase 1.
- **`motion/react`** needs React. The proposal is to use CSS `transition` and `@keyframes` lasting 200 ms or less, wrapped in `@media (prefers-reduced-motion: no-preference)`. No dependency is needed.
- **`src/components/ui-new/` and "switch screens by changing imports"** have no direct equivalent. The proposal is to add a new stylesheet, `src/ui/static/app-new.css`, built on CSS custom properties: the theme tokens first, then component rules. Any new static assets will go in `src/ui/static/ui-new/`. `app.css` is never edited or deleted.
- **UI switch:** the new sheet will apply only when `<html data-ui="new">` is set. A few lines at the top of `index.html` will set that attribute when `?ui=new` is in the URL or `localStorage['till-ui'] === 'new'`. **It is off by default** (since the rollout it is on, see section 14), and `?ui=old` turns it off again. A server or env flag would need `server.ts` changes, so I would avoid it unless you prefer it.
- **No dependency will be added** without asking you first. None is needed for the plan above.

## 2. The test contract (what the redesign must not break)

The Playwright tests locate elements by **id, class, data attribute and visibility**, not only by id. All of the following must stay exactly as they are:

- **Ids:** every `id` in `index.html`, plus the ids that `app.js` creates.
- **Classes that `app.js` creates and tests use:** `.product`, `.out-of-stock`, `.price`, `.qty`, `.name`, `.line-total`, `.controls`, `.notes`, `.payment-line`, `.pay-method`, `.pay-amount`, `.pay-ref`, `.pay-tendered`, `.pay-remove`, `.sale-pick`, `.refund-qty`, `.momo-confirm`, `.momo-not-received`, `.cashup-count`, `.cashup-amount`, `.print-problem`, `.refund-row` and `.import-bad`.
- **Data attributes:** `data-product`, `data-sku`, `data-cart="dec|inc|price|discount|del"`, `data-index`, `data-value`, `data-item`, `data-payment`, `data-sale` and `data-admin-only`.
- **ARIA:** every `aria-label`, plus `role="alert"` and `role="status"`.
- **Visibility:** many elements are shown and hidden with the `hidden` attribute, and tests use `:visible`. A new `display:` rule on such an element would show it again. That is why `#catalog .product[hidden]{display:none}` already exists. The new sheet must start with `[data-ui="new"] [hidden]{display:none !important}`.
- **Button text** is user-facing copy and some tests match it. Copy changes are out of scope.

## 3. Data shapes the UI uses (real, copied from source)

All money is an integer number of pesewas. `app.js` formats it with `money(minor)` as `GHS 12.50` and parses typed text with `parseGhs`.

**Product**, from `GET /api/products` (`server.ts` ~330):
```ts
{ productId: string; sku: string; name: string;
  unitPrice: number;            // pesewas
  taxRateBp: number;            // basis points: 1250 means 12.5%
  isTaxed: boolean; lowStockThreshold: number; onHand: number;
  barcode: string | null; serialTracked: boolean }
```

**Cart line**, client state in `app.js` (`state.cart: Map<productId, line>`):
```js
{ product /* the Product above */, quantity: number, discount: number /* pesewas off the line */,
  overridePrice: number | null, overrideReason: string }
```

**Quote**, from `POST /api/quote` (`src/domain/checkout.ts`):
```ts
interface QuoteLine { productId: string; sku: string; name: string; quantity: number;
  catalogPrice: number; unitPrice: number; discount: number; tax: number; lineTotal: number }
interface Quote { lines: QuoteLine[]; subtotal: number; discountTotal: number; taxTotal: number;
  total: number; approvalsNeeded: ('price.override' | 'sale.discount.approval')[] }
```

**Payment being entered**, client state:
```js
{ method: 'cash'|'card'|'bank_transfer'|'momo_mtn'|'momo_telecel'|'momo_at',
  amount: string /* typed GHS text */, reference: string, tendered: string /* cash only */ }
```

**Sale / receipt**, from `POST /api/checkout` (`checkoutResponse`, `server.ts` ~1290):
```ts
{ saleId: string; receiptNumber: string; currency: string; paymentStatus: 'pending'|'confirmed'|'failed'|null;
  paymentId: string|null; subtotal: number; discountTotal: number; taxTotal: number; total: number;
  tendered?: number; change?: number;             // present only when cash was handed over
  payments: { paymentId; method: 'cash'|'mobile_money'|'card'|'credit'|'bank_transfer';
              network: string|null; amount: number; status; reference: string|null }[];
  items: { sku; name; quantity; unitPrice; discount; tax; lineTotal }[] }
```

**User**, from `POST /api/login`: `{ token: string, user: { userId: string, fullName: string, role: 'cashier'|'manager'|'admin' } }`. `GET /api/users` returns `[{ userId, fullName, role }]`.

The Z-report, sales report, unconfirmed MoMo, found sale and import result are also rendered by `app.js`. Their fields are visible in `showZReport`, `runReport`, `loadMomo`, `showSale` and `showImport`.

## 4. Screens and flows

| Screen | Element | Notes |
| --- | --- | --- |
| Pair till | `#pair-view` | Shown once per PC. An admin enters a till name and their PIN. |
| Login | `#login-view` | Pick a cashier, then enter a PIN. The cashier's role drives which buttons are shown. There is no role switch; log out and log in again instead. |
| Sale | `#till-view` | A header with shift and tool buttons, the catalog (`#products-panel`) with the scan/search box, and the cart (`#cart`) with payments and **Sell**. |
| Manager approval | `#approval-dialog` | Approves a price override or a discount above the cashier's limit. |
| Receipt | `#receipt` dialog | Shows the authoritative totals and change, and prints automatically with a Retry button. **New sale** closes it. |
| Find sale, refund and void | `#sale-dialog` | Search, show the sale, reprint it as a COPY, refund selected items, or void the whole sale. |
| Manage | `#manage-dialog` | Add staff (admin), add product, receive stock, set the cash-up limit, import CSV (admin) and back up (admin). |
| Sales report | `#report-dialog` | Managers and admins only. |
| Unconfirmed MoMo | `#momo-dialog` | Everyone can see the list. Only managers and admins can confirm or mark a payment not received. |
| Cash-up | `#cashup-dialog` | A blind count by denomination. A manager's PIN is needed when the drawer is over or short. |
| Z-report | `#zreport-dialog` | Shown on screen, with Print. |

The till has no separate "inventory" or "dashboard" screen. Inventory is part of Manage (add product, receive stock and import), and the sales report plus the Z-report are the reports.

Flows and the `app.js` code behind each one:

| Flow | How it works |
| --- | --- |
| Add item | Click a `.product` card in `addToCart`, or scan and press Enter in `scanSubmit`, which matches the exact barcode or SKU. |
| Change quantity | The `data-cart` buttons `inc` and `dec`. |
| Remove item | `data-cart="del"`. Taking the quantity to 0 also removes the line. |
| Discount | `data-cart="discount"` opens a `prompt()`. |
| Price change | `data-cart="price"` opens two `prompt()`s. A manager approval follows if one is needed. |
| Search | Typing filters the catalog in `filterCatalog`. |
| Choose payment | The `.pay-method` select. **Add payment** adds a split payment. |
| Take payment | **Sell** runs `checkout`, which uses an idempotency key and retries when the server is busy. |
| Give change | The `.pay-tendered` input works out change due on screen. The receipt shows the server's `tendered` and `change`. |
| Print receipt | Printing starts on its own, and a Retry button appears if it fails. Reprinting is done from Find sale. |
| Void cart | `#void-cart` asks with `confirm()`. |
| Refund or void a sale | Done from Find sale, with a manager's PIN and a reason. |
| Shift | Open shift asks for the float with `prompt()`. Close shift opens the cash-up dialog, which leads to the Z-report. |
| Logout | `#logout`. |

### Markup that lives inside logic: needs your decision

Most of the dynamic markup is built as `innerHTML` template strings **inside logic functions** in `app.js`: `refreshProducts`, `renderCart`, `renderPayments`, `showReceipt`, `searchSales`, `showSale`, `loadMomo`, `runReport`, `closeShiftFlow` and `showZReport`. There are two ways to handle this:

- **Option 1, CSS-only (recommended).** Leave `app.js` and `index.html` markup unchanged. The whole redesign happens in `app-new.css`, keyed on the ids, classes and `data-ui="new"`. This carries the lowest risk to behaviour. It is limited to what CSS can do: layout, colour, type, spacing, states and transitions. It cannot add icons or reorder content inside the template strings.
- **Option 2, CSS plus small markup edits.** Change template strings in `app.js` or markup in `index.html`, for example to add icon elements or wrapper `<div>`s. That means editing the logic file, and the brief's rule is "markup only". It also conflicts more with PR #13.

These native browser dialogs **cannot be styled with CSS**:

- `prompt()` for price change, discount, opening float and discount limit
- `alert()` for errors in those flows
- `confirm()` for void cart

Replacing them with styled `<dialog>`s would change control flow in `app.js`, which is beyond a look-only change. I propose leaving them as they are, unless you approve it as a separate behaviour change, done test-first.

### Oddities found

- `#detailed-receipt` in `index.html` uses inline styles, and `app.js` never fills it. It stays hidden. I will leave it untouched.
- `src/ui/static/products-list.html` and `receipt.html` are not referenced by the app or the tests. They can be reached only by typing their URL. **Are they in scope?** I assume not.
- `DESIGN.md` §6 mentions `#manager-actions` and `#admin-actions`, but neither exists in the markup. That is a docs drift and not part of this task.
- `admin-mobile/` (Expo / React Native) is **out of scope** unless you confirm otherwise.

## 5. Commands and baseline

These are the results on `origin/main` `660892d`, run in a clean checkout after `npm ci` (exit 0).

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `npx tsc --noEmit -p .` | **exit 0** |
| Unit and integration | `npx vitest run` | **exit 1**: 37 files, 312 passed, **1 failed**, 1 skipped (314 tests). |
| Rerun of that failure | `npx vitest run tests/refunds.test.ts` | **exit 0**: 11 passed. |
| Browser | `npx playwright test` | **exit 0**: **26 passed** (2.9 min). |
| Lint | none configured | n/a |
| Build | none, because Node runs `.ts` directly | n/a |

- **The vitest failure:** `tests/refunds.test.ts > refunds and voids > a refund needs a manager PIN and a reason; ...` failed with `Error: Hook timed out in 10000ms.` It passed when the file was run on its own, so it looks flaky under full-suite load rather than a real failure. It is unrelated to the UI. Phase 3 will compare against this baseline: everything else passes.
- **Why 26 browser tests and not 28:** the two extra tests are in `tests/browser/till-polish.e2e.ts`, which comes with unmerged PR #13 and is not on `main`.

## 6. Conflict with PR #13

PR #13 (`fix/till-refund-cap-scan-focus`) changes `src/ui/static/app.css` (+21), `app.js` (+104/−) and `index.html` (+6/−). The refund dialog's `#refund-payouts` rows do not exist on `main`.

The CSS-only approach adds a new file and touches `index.html` only for the switch snippet and one `<link>`. That keeps the conflict small: at most the `<head>` of `index.html`. Once #13 merges, the new sheet will also need rules for `#refund-payouts`.

## 7. Proposed approach after "go" (for your approval)

1. **Phase 1:** three directions as static mockups in `design-preview/`, built with the real shapes above. Plain HTML and CSS, nothing loaded by the app.
2. **Phase 3:** add `app-new.css` (tokens first, then components, then screens), add one `<link>` and a roughly 5-line switch snippet in `index.html`, keep `app.js` unchanged, and keep the switch off by default.
3. **Each screen:** run tsc, vitest and Playwright with the switch off, then repeat the Playwright run with the switch on. That needs a test-only way to set `localStorage` before a page loads, which I will propose before adding.

## 8. Motion (new look only)

Framer Motion (`motion/react`) needs React and a package install, so its patterns are carried over into CSS in `app-new.css`. The motion tokens are `--ui-duration*`, `--ui-ease` and `--ui-ease-spring`.

| Where | What | Framer Motion equivalent | Length |
| --- | --- | --- | --- |
| Product cards, header buttons, cart buttons, Sell | Scale to 0.97 while pressed, with a slight overshoot on release | `whileTap={{ scale: 0.97 }}` with a spring | 100 ms |
| Hover and focus on cards, buttons and inputs | Colour and border change | `whileHover` (colour only) | 150 ms |
| `#scan-message`, `#checkout-error`, `#payment-status` | Fade in and slide down 4 px when the line gets text | `initial` / `animate` "fadeInDown" | 180 ms |

- **Reduced motion:** with `prefers-reduced-motion: reduce`, every duration becomes 0, the press scale becomes 1 and the alert animation is turned off.
- **Properties:** only `transform`, `opacity` and colours are animated, so nothing changes size or pushes other content around.
- **Left out on purpose:**
  - Staggered entrance of cart lines: `app.js` rewrites the whole list on every change, so each line would replay at every quantity tap.
  - Exit animations: these would need JavaScript to hold an element on screen after the till removes it.

## 9. Shop brand (new look only)

- **Chosen design:** option B for the login (split screen, red brand panel on the left), option C for everything else (a red banner with a scalloped awning edge, and a solid red total block). The sale screen follows the shop's reference picture: product tiles with a coloured top rule, a large price at the bottom, and a cart column ending in one large Sell.
- **Reusable parts**, in `src/ui/static/brand/`:
  - `tokens.css`: the brand colours, in one place.
  - `brand.css`: the banner, the logo slot and the login brand panel.
  - `brand-bar.js`: builds them and reads `brand.json`.
  - `brand-bar.test.ts`, under `tests/`: tests for the config reader.
  - Another app can use them by loading the two CSS files, adding `class="brand-theme"`, and calling `mountBrand()`.
- **Config:** `brand/brand.json` sets `shopName` and `logo`. The logo must be a `.svg` or `.png` inside `brand/`; while it is empty, invalid or missing, a "Your logo" placeholder shows. The logo has a fixed height and keeps its shape.
- **Loading:** `ui-switch.js` adds the brand files only when the new look is on. With the look off, no brand file is requested (test 32).
- **Colours:** placeholders `#c8102e` / `#9e0b22` on white until the real codes arrive. Red is used for the brand, the main actions and the total only. Errors use maroon `#6b1d2a` in an outlined box with ⚠, and "Not received" has ✕, so neither depends on colour.
- **Motion:** product tiles lift 2 px on hover (on devices with a mouse) and press to 97 %. Sell presses to 98 %. The timing approximates a Framer Motion spring (stiffness 400, damping 17) in 160 ms. It is all CSS, because Framer Motion needs React, which the till does not use, and it is turned off under reduced motion.
- **Not built, because each needs new data or behaviour:**
  - category chips (products have no category);
  - Cash/MoMo/Card tiles and F-key shortcuts (payment stays a select per split line);
  - a sale number and an "Online" badge;
  - the till name in the banner (no API returns it to the sale screen);
  - a logo on the printed receipt (printing is unchanged; only the on-screen receipt shows it).

## 10. STAN Prestige Plus: banner and side menu (new look only)

Section 9 described the earlier white-and-red brand: an awning banner and placeholder colours. This section replaces it.

- **Colours** (`brand/tokens.css`):
  - brand red `#e01c23` for the main actions, the open tab, badges and the line under the banner;
  - dark red `#630f0b` for pressed states, headings and the focus ring;
  - light red `#fde8e9` for soft highlights;
  - white;
  - `#141414` for text, and the greys `#4a4f57`, `#d5d7db` and `#f6f7f9`;
  - `#6b7079` for input edges, because they need 3:1 contrast and `#d5d7db` is only 1.44:1;
  - green `#166534` on `#dcfce7` for paid up and confirmed.
  No blue remains; test 39 checks the computed colours of the rendered screens. The logo image is shown as supplied.
- **Banner** (`brand/brand-bar.js`, `brand/brand.css`): white, with a 3 px red line underneath. It holds the menu button, the logo slot, the till's own scan box (moved, same element), the till's shift chip and its Open/Close shift and Last Z-report buttons (moved), and the user's initials.
- **Side menu** (`brand/side-menu.js`, `brand/side-menu.css`):
  - Open (option B): 270 px, the open tab solid red with white text.
  - Folded (option C's strip): 76 px, the top section only, icon over a short label, the open tab light red.
  - Sections fold with a chevron, and long sections show 3 tabs plus "Show N more".
  - The fold and section choices are saved per user on the till, in `localStorage["till-menu:<userId>"]`. With nothing saved, screens narrower than 1200 px start folded.
  - Below 768 px the open menu lies over the page and dims it, so the page is never pushed or scrolled sideways. It always starts folded there, and closes on a tab, a tap outside it or Escape. That tap presses nothing on the page. Opening it there isn't saved, so the choice made on a wide screen stands (tests 50 to 54). The width is set once, in `side-menu.js` (`NARROW`).
- **The till's own buttons are moved, not copied:** Find sale, Unconfirmed MoMo, Sales report, Manage (as Products), Discount limit and Log out. app.js still decides who sees them, and the server still refuses what a role may not do. Products, Goods received, Staff & PINs, Backups, Data import and the cash-up limit each open Manage with their own form only.
- **Settings** shows to managers and admins, so managers keep the cash-up and discount limits they have today. The rest of Admin is for admins only.
- **Pages** for tabs with no backend say "Not available in the till yet — keep using the paper forms" and hold no controls: Sales history, Activity log, and Tills & devices.
- **Pages with the office's data** (`tabs/`): Customers, Hire purchase with the Goods Received Form columns, Payroll deductions, and the sync behind the "Last synced" line at the foot of the menu. They load when somebody opens them, and share their lists and styles with the office pages (`shared/`).
- **Suppliers** (`tabs/suppliers.js`) is the till's own list, for managers and admins: look up, add and change.
- **Dialogs stay dialogs:** each opens from the menu over the page, and the menu is usable again once it is closed.
- **Motion:** `vendor/motion.js` is the framework-free build of Framer Motion (`motion` 15.0.3, MIT), copied byte-for-byte (unit test). It springs the menu fold (stiffness 400, damping 40) and gives a press to taps (scale 0.97, then a spring back). It is skipped under reduced motion.
- **Badges:** the unconfirmed MoMo count and the staff count, from real data only. "Due today" and the number of tills have no data, so they show no badge.
- **Logo files:** put `logo-full.png` (and later `logo-mark.png`) in `src/ui/static/brand/`, then set `"logo": "brand/logo-full.png"` in `brand/brand.json`. File names may not contain spaces. Until then, the "Your logo" placeholder shows.
- **Not done:** the till's name in the banner (no API gives it to the sale screen), and a logo on the printed receipt (printing is unchanged).

## 11. For the reviewer: changes after the red tests, the vendored file and one extra tab

### Tests changed after the red-tests commit (134a7a9)

- **Test 39, "no blue":**
  - **Why it changed:**
    - As first written, it called a colour blue when its hue was 190–260 and its HSL saturation was at least 0.15.
    - Near white, HSL saturation is inflated, so the shop's own light grey `#F6F7F9` counted as 18% saturated and blue. The first build run reported 207 such elements: table headers, Manage forms and the scan box.
    - It now measures chroma instead: the largest colour channel minus the smallest, at least 0.08.
  - **What still fails it:** real blues and the old slate greys (`#475569` has chroma 0.13).
  - **What now passes:** the greys the shop chose, `#4A4F57` and `#F6F7F9`.
  - **The sweep was widened later**, in its own commit. It now covers every new-look screen: login, sale, the cash-up page and dialog, Z-report, receipt, find sale (results and detail), MoMo, reports, hire purchase and Manage.
  - **The wider sweep is proven to work:** a blue planted on the MoMo and Z-report close buttons made it fail, and it passed again once the plant was removed.
- **Tests 36–37:**
  - **Why they changed:** they expect the "Show more" lists already open. Only the new-look test hook (`TILL_UI=new`) saved that state, so with the look off the menu showed 3 tabs per section and the tests failed.
  - **The fix:** each test now saves the state itself, and test 35 clears it to test the default.
  - **What did not change:** the menu code and the expected tab lists.

### Why `motion` is vendored

- **What it is:** the npm package `motion` 15.0.3 by Motion B.V., the framework-free build of Framer Motion.
  - Licence: MIT; the text is in `src/ui/static/vendor/motion.LICENSE.txt`.
  - It was added as an exact devDependency (`"motion": "15.0.3"`) with your approval.
- **Why it's copied into the till:** the till is plain HTML and JavaScript with no build step, and the till machines must work offline. So `node_modules/motion/dist/motion.js` (the UMD build, which sets `window.Motion`) is copied unchanged to `src/ui/static/vendor/motion.js`.
- **Checksum:**
  - SHA-256 `c37ba99f27232bf8d99ff79fe9e3eb121b4262a7bc6cb821bdc70843bfdceea6`, identical for both files.
  - `tests/vendor-motion.test.ts` checks the pinned version and that the two files match byte for byte.
  - `.gitattributes` marks `src/ui/static/vendor/**` as binary, so git never changes its line endings.
- **When it loads:** only when the new look is on (test 40 checks this). It is used for the menu-fold spring and button presses only, and is skipped under reduced motion.
- **If it fails to load:** everything still works, just without animation.

### The Discount limit tab

- **What was added:** a "Discount limit" tab under Admin, shown to managers and admins. It wasn't in the menu list in the brief.
- **What it is:** the till's existing `#discount-limit` button, moved unchanged.
- **Why:** managers can change the discount limit today. Without the tab the new look would have taken that away from them, because the Admin section's other tabs are for admins only.
- **Who can see it:** the same people as before, and the server checks every change as it always has.

## 12. White-label brand packs (new look only)

The till shows whichever company's **brand pack** is active. No company's name, contact details or colours are in the code; a test (`tests/no-company-details.test.ts`) fails if any pack's name, phone numbers, email, address or brand colours appear in tracked source outside `src/ui/static/brands/`. Not checked, on purpose: the background and text colours (plain white and near-black appear all over the stylesheets) and `src/ui/static/vendor/`.

- **Packs:** `src/ui/static/brands/<id>/`, each with `brand.json` and its logos:
  - `stan-prestige-plus`: the first company;
  - `default`: neutral, "Business Store Till", no logo. It's used when no brand is set or a pack is broken;
  - `sample-co`: a made-up company (Nkoso Traders) with test logos, so the tests prove a second brand works.
- **Choosing the pack:** `"brand"` in `till.config.json`, or `TILL_BRAND`, read at start-up. Switching it needs a restart, not a rebuild.
- **Shared code:**
  - `src/ui/static/brand/brand-pack.js` checks a pack and makes the colour tokens. It's plain JavaScript with types and no dependencies, so the till server, the till page, the admin app and a Capacitor app can all import it.
  - `src/brand/loader.ts` picks and loads the pack on the server.
- **What the till serves** (only from the active pack):
  - `/brand/brand.json`: the details;
  - `/brand/tokens.css`: the colours, as the `--brand*` and `--ink` variables;
  - `/brand-pack/<file>`: only the pack's own two logos.

  Anything under `/brands/` is refused, so another pack's files are never served.
- **Safety:**
  - `brand.json` is checked at start-up for required fields, lengths and `#rrggbb` colours. A missing, broken or unsafely named pack logs an error and the neutral pack is used.
  - Logos must be PNG, JPG or WebP. The till checks the file's first bytes, not just its name, and refuses SVG and anything over 2 MB. A bad logo is dropped and "Your logo" shows; so does one that fails to load in the page.
  - A logo address is matched against the pack's own checked file names after decoding, so `..`, `/` and `\` (plain or %-encoded) never reach the disk.
- **Contrast:** if white text on the primary colour, the primary colour on the background, the open tab's dark-on-light, or body text falls below 4.5:1, the colour is darkened step by step until it passes. A background or light shade that is really a dark colour is lightened instead. Each change logs a warning.
- **Status colours are fixed for every brand:** errors, overdue and not received are `#7f1d1d` on `#fee2e2`; paid up is green; pending is grey.
- **Where the logo mark is used:**
  - the banner, in place of the full logo while the menu is folded;
  - the login panel;
  - the browser tab icon.

  The full logo is used in the banner when the menu is open and on the on-screen receipt.
- **Not done yet:**
  - Settings › Branding (edit and upload in the till). It needs a new admin-only endpoint and a place outside the source tree for edited packs, so it's a separate task.
  - The printed receipt still takes the shop name from `shopName` in `till.config.json`, a second source, because printed receipts wait until after the shop rehearsal.

### How to add a new company

1. **Copy a pack:** copy `src/ui/static/brands/default/` to `src/ui/static/brands/<new-id>/`. The id may contain lower-case letters, digits and dashes, e.g. `kofi-hardware`.
2. **Edit the details:** edit `<new-id>/brand.json`:
   - `businessName` (up to 60 characters) and `shortName` (up to 24);
   - `tagline`, `address`, `phones` (up to 3) and `email`;
   - `receiptHeader` and `receiptFooter`, shown on the on-screen receipt;
   - the five `colours`: `primary`, `primary-dark`, `primary-light`, `background` and `text`, each `#rrggbb`;
   - `logos`.
3. **Add the logos:** put them in the same folder, as PNG, JPG or WebP files of at most 2 MB, with plain file names:
   - `logo-full.png`: wide, for the banner;
   - `logo-mark.png`: square, for the folded menu, the login panel and the tab icon.

   Name them in `"logos": { "full": "logo-full.png", "mark": "logo-mark.png" }`.
4. **Switch to it:** set `"brand": "<new-id>"` in the till's `till.config.json`, or set `TILL_BRAND=<new-id>`, then restart the till (`npm run till`).
5. **Check the start-up log:**
   - "brand pack … not found" or a field error means the neutral pack was used instead;
   - "too low in contrast; using …" means a colour was adjusted;
   - a logo error means "Your logo" is showing.

For STAN Prestige Plus, the shop's `till.config.json` must say `"brand": "stan-prestige-plus"`. Without it, the till shows the neutral "Business Store Till".

## 13. Required checks on `main`: do these with the merges

- When #16 merges, add `browser-new-look` to `main`'s required checks in the same step.
- When #18 merges, add `browser-sample-co`.

Not before: a required check blocks every PR into `main` whose branch doesn't have that CI job yet.

## 14. The new look is the default

- **A browser that never chose a look gets the new one.** Nothing is saved for that, so `localStorage['till-ui']` holds only what somebody chose.
- **`?ui=old` is the way back:** it's kept in that browser until `?ui=new` is opened there. A browser that chose a look before keeps it. For the full-screen till window, `till-window.ps1` does it with `-Look old` and `-Look new`.
- **The checks on a pull request keep their names.** `browser` tests the old look on purpose (`TILL_UI=old`), `browser-new-look` and `browser-sample-co` the new one. On your own PC, `npm run test:browser` tests the new look.
- **The old look can go** once no shop needs the way back. Then `app-new.css` no longer needs its `[data-ui='new']`, and `browser` can test the new look.
