# The user's Chrome and the agent's own browser

Web steps run in a clean browser by default: like a private window, it has no sign-ins and is never the user's own.
Whichever browser is used, the background way never brings it to the front. Two routes keep a sign-in.

## The Chrome the user is using (`--chrome`)

Use it only when the user asks you to work in their browser or on a page they have open.

- The first time, run `slipwing connect` and tell the user that Chrome will show a prompt they must allow.
  Remote debugging has to be switched on at `chrome://inspect/#remote-debugging`; only the user can do that.
- The prompt waits 20 seconds. When `connect` reports "waiting for remote-debugging approval", ask the user to bring
  Chrome to the front and run `connect` again.
- After the user restarts Chrome, the first use asks again.

Once connected, run multi-step work with `run --chrome`; it shares the connection and asks nothing more. `web.open(URL)`
opens its own new tab and leaves the tab the user is looking at alone. To work in a tab the user already has open, claim
it by address first:

```js
await web.cmd("tab", "claim", "--url", "example.com/orders");
await web.fill("Note", "tomorrow at three");
await web.click("Save");
return await web.waitText("Saved");
```

Save it as `task.js` and run `slipwing run --file task.js --chrome`.

One run at a time works in the user's Chrome, and one in `--space`: a second run started meanwhile is refused with
`BROWSER_BUSY` before it touches a page. Wait for the first (`job wait ID`), then run it.

The address and text of the page in one of the user's Chrome windows: `slipwing current --window ID`.
`route: "web"` means the background connection reaches it; `route: "desktop"` means it does not, and later steps would
need the real mouse and keyboard, so ask the user first.

Single commands take the page handle `data.page` from the reply of `slipwing current --window w-1234`; put it in
place of PAGE (a page that navigated needs the value `follow` returns, or `current` again). These lines work the same in
Bash and PowerShell:

```bash
slipwing edit --page PAGE --field "Email" --value "a@example.com"
slipwing click --page PAGE --on "Save" --role button --expect-text "Saved"
slipwing follow --page PAGE --link "Next"
```

## The agent's own browser (`--space`): sign in once, work in the background later

The user's Chrome asks for approval after every restart. When a site needs a sign-in and the user's Chrome should stay
untouched:

```bash
slipwing space --login https://example.com/login   # opens the site in plain Chrome; the user signs in there
slipwing space --close                              # after they signed in: closes the window and frees the profile
slipwing run --space --file task.js                 # later runs keep that sign-in, in the background
```

The sign-in window is the installed Chrome opened directly, with no automation flags, so a security challenge treats it
as a real browser. It is separate from the user's Chrome and cannot see their tabs. `--login` opens a window, so tell
the user first; the sign-in lands in the same profile `run --space` uses.

`slipwing space` reports whether the background browser is running and its profile directory exists. Confirm sign-in on
the site itself by reading an account-only page with `run --space`.

Some sites check every page and refuse any browser the agent runs, signed in or not. `web.open` waits about 15 seconds
on such a check, then stops with `BROWSER_REFUSED`. Tell the user; the route left for that site is their own Chrome
(`--chrome`). In their Chrome the same code means the check is waiting for them in that tab. `--mode watch` does not
help: its web steps run in the user's own Chrome on screen, not in this profile.

## Run the bundled browser directly

A new page with the user's sign-ins: `slipwing browser --auto-connect --session my-chrome open URL`. Never give a session you connected to the user's Chrome to `run --session`: it stays connected to that browser. More: `slipwing browser skills get core`.
