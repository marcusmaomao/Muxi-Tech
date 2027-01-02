---
name: verify-app
description: "Drive the target app through its real user paths and collect evidence. Use after a behavior change, before claiming the change works."
---

# Verify App

This is a Muxi starter skill. Copy it to `.cursor/skills/verify-<app>/` and replace every `<app>` placeholder. Keep the driver script in the target repository; this template does not vendor Playwright or any upstream sample app.

Read [`feature-map-example.md`](feature-map-example.md) first, then the feature file that matches the change. Do not load the whole map unless you are doing a broad sweep.

## Isolate the instance

`test -f .git` means this tree is a Git worktree checkout. In that case every launch and drive command must use a checkout-specific port and user-data directory. Do not attach to the developer's main browser session or to a shared CDP port such as 9222.

## Doctor before driving

Run the project's health check before any proof:

1. Confirm the app process is the build under test, not a stale bundle.
2. Confirm the URL, port, and user-data directory belong to this checkout.
3. Confirm login or seed data if the feature requires it.

A screenshot of a stale build is not evidence.

## Drive the user path

1. Open the feature file for the change.
2. Enter the feature the way a user would: visible navigation, registered shortcuts, or the documented URL.
3. Exercise the success path and every cancel, error, empty, and reload path the change can affect.
4. Prefer accessible names, roles, and stable `data-*` attributes. Coordinate clicks are a fallback.
5. Wait for an observable end state. Do not treat a fixed sleep as proof.

Use Playwright or `playwright-cli` as the driver. Use `bombadil browser test` when the change needs destructive exploration beyond the scripted path.

## Proof bar

A claim is done only when a skeptical reviewer can rerun the same path and see the same result.

- Capture the trigger and the stable end state.
- Check side effects, not only pixels: DOM text, URL, network result, downloaded file, or a reload round-trip.
- If a path cannot run, name the blocker and cover the closest real path that remains.
- Agent self-report is not evidence.

## Clean up

Stop checkout-only processes, close the isolated browser profile, and leave the main workspace session untouched.
