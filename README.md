# signalk-espos-hmi

A touchscreen helm display for Signal K. It shows layouts made in the
[espOS HMI designer](https://github.com/signalk-espOS/signalk-espos-hmi-designer)
in the browser, drawn by the same LVGL code the espOS panels run, compiled
to WebAssembly. One design looks the same on a Full HD helm monitor and on
an ESP32-P4 panel.

It is meant for digital switching and the values around it: switches,
tanks, batteries, alarms.

## Use

1. Install **espOS HMI** from the Signal K App Store. It starts with one
   display, **Helm**, at 1920 × 1080.
2. Open **Webapps → espOS HMI**. Until a layout is pushed, the display
   shows a starter layout made from the switches and tanks the server
   knows.
3. In the HMI designer, pick the browser display as the target and push.
   Every open page of that display switches to the new layout at once.

More screens: open `/signalk-espos-hmi/?settings` (or **Settings** under
the list of displays) as admin and add a display per screen, each with
its size. Changes reach open displays at once. Open a display directly with `?display=<address>`, for example
`/signalk-espos-hmi/?display=salon`.

A display can show another display's layout instead of its own: pick
that display under **Layout**. A push to it then reaches every display
that follows it, each letterboxed to its own size, and the designer
cannot push to a follower on its own.

Add `screen=<id>` to the address to open on one of the layout's screens
(`?screen=tanks`, or `?display=salon&screen=tanks`), for example a
second monitor that starts on the tanks. A new layout opens on that screen
again.

A reading the server stops sending shows a dash: when the page's
connection to the server has been closed for 10 s, when the server sends
null for it, when the server has not sent it again 5 s after a
reconnect (it lost the reading in a restart), and after a layout's
`stale_s` without a new value. A connection that goes silent without
closing counts as closed once 10 s pass without a message and the server
then does not send its discovery document (`/signalk`) within 5 s; a
proxy's error page does not count. So readings from a server out of reach
turn to dashes 20 to 25 s after the last message when that check fails;
one that passes starts another 10 s wait, so a server lost just after it
takes longer. A stream that stalls on
a server that still answers is caught only by `stale_s`. A toggle or a
lamp greys out instead, as on the panel, and a greyed toggle takes no
tap. For these, `stale_s` only switches the expiry on: they grey out
once their path's own positive `meta.timeout` passes without a value
(with `stale_s` 10 and `meta.timeout` 60, after 60 s), and never from
silence on a path without one or on an event path. An autopilot keeps
its last engaged state, since a cleared one would read as standby.

### Screens and scenes over Signal K

Each display publishes its screen ids at `displays.<id>.screens` and the
screen it was last told to show at `displays.<id>.screen`, as an espOS
panel does under its hostname. A PUT to `displays.<id>.screen` with a
screen id, `"next"` or `"prev"` turns every open page of that display
there, so a rule, a button or a voice command can change the screen.

A PUT to `displays.scene` with a screen id shows that screen on every
display that has one of that id: this plugin's displays and the espOS
panels that list it, so a scene such as `anchor` turns the whole helm at
once. It answers 400 when no display has the screen (only a same-name
panel listing it still counts as none, and is named), 502 when none took
it, and 409 when a later scene or a new layout came first; a
display whose layout cannot be read is named in the answer and the rest
still turn. Once a scene has turned its displays, a later scene no longer
makes it fail: it answers 200, and `displays.scene` names the later one.
A new layout while the panels answer still gives 409, whose message says
how many displays turned and which did not. A scene that no display has
overtakes nothing; one that went out to a display or panel does, even if
every panel then refuses it. Each display left out is named with the
reason: its layout could not be read, the panel refused, the panel gave
no answer within ten seconds or the server lost the request on its way
(it may still switch), or another source
writes the display's screens, most likely a panel whose hostname is the
same as one of this plugin's displays; when this plugin's display of
that name lists the screen too, it is shown, and the answer says the
panel may not have switched. A display keeps its id when its name
changes, so change the panel's hostname in its espOS settings instead.
A restart of the plugin while the scene is on its way answers 503 and
names no display: before the scene went out the message says only that
the plugin restarted, and after it went out it says that it went out, so
check the panels. Each panel applies the screens in the order it gets them; a
panel that answers late to one scene may still show it after a newer one. "Took it" means the open pages were told and the panels
answered; a page with an older renderer may stay where it was. A tap on a tab and a
page's `?screen=` are not reported back, so `screen` says what was chosen
over Signal K, or the layout's first screen after a push, and `"next"` and
`"prev"` step on from that.

A display set to **show values only** never switches anything, whoever
taps it. Its tabs and swipes still change the screen; lists on it do not
scroll.

An alarm covers the lower half of the display with its message and an
**ACK** button, for the levels the layout's **Alert overlay** in the
designer names, as on an espOS panel. ACK acknowledges it on the server; on
a display set to show values only it closes the message on that display
alone. The page makes no sound, whatever the layout asks for. That needs a
renderer with `jlp_set_alerts`; with an older one, alarms show only in the
`notifications` and `alert` widgets.

A `chart` widget draws the boat's charts and the AIS targets around it
from [signalk-espos-charts](https://github.com/signalk-espOS/signalk-espos-charts)
on the same server, as an espOS panel does. Without that plugin it shows
the own vessel on a plain background.

## On the chart

A chartplotter with Plotter Extensions (Freeboard-SK 3.5 or later) can
show a screen of a display as a tile on the chart. In the chartplotter,
press and hold an empty corner and pick **HMI tile** in the size that
fits; press and hold the tile to choose the display and the screen. The
tile shows only that screen's widgets, cut to their own size, so a screen
made for the chart with one to four widgets fits best. Values come
through the chartplotter's own Signal K connection, so the dashes for a
server out of reach described above do not apply to a tile: there a
reading clears when Signal K sends it as null (its fields with it) or
after the layout's `stale_s`. A tile shows values
only unless **Switch from the chart** is set, and then it switches as the
chartplotter's signed-in user.

On a dense screen (a Retina display, or a tile larger than its screen
was designed) the tile draws at the screen's own resolution, with
TrueType text, so it stays sharp. That needs a renderer with
`jlp_set_scale`; an older one draws at layout size and the browser
scales the picture. The panel firmware draws as before.

The chart shows through a tile: the widgets are drawn as frosted glass
at the chartplotter's panel opacity, and follow its light or dark theme
and its night mode. That needs a renderer with `jlp_set_glass`; an older
one draws solid tiles. In a side panel, such as Freeboard-SK's **Widgets**
panel, nothing worth seeing shines through: set **Background** to **Solid**
in the tile's settings there. Any layout can ask for the same look on a panel
or a browser display with `theme.style: "glass"`.

## Beside the chart

Freeboard-SK 3.6 or later can show a whole display beside the chart, with
its tabs, switches and alarms. Tick **Settings → Display → Enable split
view** there, press the **Split view** button in the right-hand toolbar and
pick **HMI:** and the display's name. The divider changes the width, the
arrows under it swap the sides.

The room beside the chart is narrow and tall, so a layout made for a wide
helm screen gets small there. Add a display of its own under **Settings**
with one of the sizes **beside the chart**, and design a layout for it: it
is a target in the designer like any other display. Reload the chartplotter
after adding or renaming a display.

A display follows the chartplotter's light or dark theme and its night mode
there. It switches as on its own page, unless it is set to **show values
only**.

## Hardware

A Raspberry Pi 5 or better, or any PC, with Chromium in kiosk mode:

```bash
chromium --kiosk --noerrdialogs --disable-pinch \
  "http://<signalk-server>:3000/signalk-espos-hmi/?display=helm"
```

The page asks the browser to keep the screen awake while it is open. The
browser grants that only on HTTPS or `localhost` and may release it, so a
kiosk on plain HTTP should also turn off screen blanking in the operating
system.

## Access

Viewing needs read access to the server. Switching sends a Signal K PUT
as the signed-in user, so with security on, the display's user needs
read/write access. Pushing a layout needs admin, as in the designer.
Servers too old to offer per-route access control gate none of the
routes below.

## Routes

Under `/plugins/signalk-espos-hmi`:

| Route                       | Access | What                                                                                              |
| --------------------------- | ------ | ------------------------------------------------------------------------------------------------- |
| `GET /displays`             | read   | The configured displays with their size and `layoutFrom`                                          |
| `GET /displays/:id/hello`   | read   | The same capability descriptor a panel serves                                                     |
| `GET /displays/:id/layout`  | read   | The layout the display shows, or the starter                                                      |
| `POST /displays/:id/layout` | admin  | Store a layout; answers like a panel's `POST /layout`, 409 on a follower                          |
| `GET /settings`             | admin  | The displays as set up, and the screen sizes to choose from                                       |
| `PUT /settings`             | admin  | Save the displays; open pages start again with them                                               |
| `GET /displays/:id/events`  | read   | Server-sent `layout` events when the layout it shows changes, `settings` when the displays change |

## Develop

```bash
npm install
npm run dev     # Vite, proxying /signalk and /plugins to $SIGNALK_DEV_URL
npm run build   # plugin to dist/, page to public/
npm test
npm run ci-lint
```

`scripts/copy-wasm.sh` stages the renderer from a sibling
`espos-p4-cockpit-wasm` checkout, or fetches the pinned commit. Keep the
sibling at or after that commit: an older bundle has no touch and shows
only the first screen, whatever `?screen=` asks for. A bundle without the
null setter or without `stale_s` (which `/hello` advertises) is never
staged, by any build: a local one is passed over for the pinned commit, and
one left from an earlier build is removed, so the page reports the
renderer missing rather than showing old readings as live. That check
reads the bundle's names only, not whether they work; the browser check
below does that.

`npm run test:renderer` runs the staged renderer in Chromium (Playwright;
`npx playwright install chromium` once, or `CHROMIUM_PATH` for another
browser) and checks that a lost reading goes back to a dash, on a null and
after `stale_s`. CI runs it on the pinned bundle, the pin tracker on a new
one before it moves the pin, and a release on the bundle it ships. A local
bundle is staged on its exported names alone: run the check on it before
you ship a build made with it.

A release whose renderer fails that check is not published to npm, while
its GitHub release stays. Running the publish again on the same tag
builds the same commit, so it helps only with a passing check that failed
for another reason (a network error); for a renderer that fails the
check, fix the pin on `main` and let the next release ship it.

## Licence

Apache License 2.0.
