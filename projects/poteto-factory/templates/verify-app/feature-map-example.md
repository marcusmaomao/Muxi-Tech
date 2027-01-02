# Feature map example

Copy this file next to the verify skill and split it into one file per feature area once the app grows. Keep each entry behavior-level: a reader should be able to run it without opening source.

Replace `<app>` and the sample feature with the real product.

## Baseline

- Start the app with the project's documented command.
- Run `doctor` and stop if the build, port, or checkout identity is wrong.
- From a Git worktree, use the isolated browser profile for that checkout.
- Prefer accessible names and stable `data-*` attributes.

## Sample feature: sign in

### What exists

A signed-out visitor can open the sign-in page, submit credentials, and land in the authenticated home view. A signed-in user can sign out and return to the gate.

### How a user reaches it

1. Open the app root URL.
2. If a session already exists, use the account menu to sign out first.
3. Follow the visible **Sign in** control.

### How to drive it

```bash
playwright-cli open http://localhost:<port>/login
playwright-cli snapshot
playwright-cli fill <username-ref> "<demo-user>"
playwright-cli fill <password-ref> "<demo-password>"
playwright-cli click <submit-ref>
playwright-cli screenshot
```

Then reload the authenticated page and confirm the session survived.

### What usually lies

- The form submits, but the next page is still the signed-out shell.
- A toast says success while the session cookie or token was never stored.
- Reload returns the user to the login gate.
- The test typed into a hidden duplicate field that the real user never sees.
- The run used a stale bundle from another checkout.

## Sweep order

1. Sign-in gate
2. Primary authenticated home
3. The feature changed in this task
4. Sign-out and reload

Add one file per additional feature area. Keep the same four headings: what exists, how a user reaches it, how to drive it, what usually lies.
