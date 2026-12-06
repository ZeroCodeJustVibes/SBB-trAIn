# trAIn: the fastest way there, walking included

A Swiss public-transport connection finder built on official SBB timetable and realtime data.

**The problem:** the SBB app always routes you to *exactly* the stop you typed. Often it is
faster to get off one station earlier, or at a different station, and walk. Or to walk a few
minutes at the start to catch a faster train.

**What trAIn does:** you set how many minutes you are OK walking at the start and at the end.
It then searches all those variants and ranks them by **when you actually arrive**. The
route the SBB app would show is marked too, so you can see how many minutes you save.

## How it works

1. Finds every station within your walking limit around the start and the destination
   (the API returns only the 10 nearest stops, so it also searches a ring around the point).
2. Queries real connections:
   - from each nearby start station to the destination (you walk first), and
   - from the start to each nearby destination station (you walk at the end).
3. Checks **every stop each train, tram or bus passes**: if a stop is within walking distance of
   your destination, "get off here and walk" becomes an option. This finds shortcuts without
   extra API calls.
4. Ranks by arrival time and drops options that are worse in every way: they leave earlier,
   arrive later, have more changes and more walking. Realtime delays are included.

Walking time = straight-line distance × 1.25 (streets aren't straight) at your chosen pace
(4, 5 or 6 km/h), plus 1 minute to get on or off the platform. Each walk has a map link
showing the real path.

Data: [transport.opendata.ch](https://transport.opendata.ch) (SBB / opentransportdata.swiss).
It needs no API key.

## Run the web app locally

```bash
npm install
```

```bash
npm start
```

Then open http://localhost:8080. The app is plain HTML, CSS and JS in `www/` with no build step.

Run the tests:

```bash
npm test
```

## Android app

`.github/workflows/android.yml` builds an APK on GitHub on every push:

- **Any branch:** open the run under *Actions → Android APK* and download the `trAIn-apk` artifact (a zip containing `trAIn.apk`).
- **Default branch (or a manual "Run workflow"):** the APK is also published as the release **`latest`**.
  Open *Releases* on your phone, download `trAIn.apk` and install it. Allow "install unknown apps" when asked.

The app is the same web app, wrapped with [Capacitor](https://capacitorjs.com). Its location
permission powers the ◎ "use my location" button.

The APK is a debug build signed with a fresh key on every run. When you install a newer
build, Android may ask you to uninstall the old one first.

Build locally (requires the Android SDK and JDK 21):

```bash
npm run android:build
```

## Optional: web version on GitHub Pages

Enable *Settings → Pages → Source: GitHub Actions*. Each push then deploys `www/` to https://zerocodejustvibes.github.io/SBB-trAIn/.

## Project layout

```
www/            web app (this is also what goes into the APK)
  js/geo.js       distances & walking times
  js/api.js       transport.opendata.ch client
  js/planner.js   the routing logic (nearby stations, variants, ranking)
  js/app.js       UI
test/           unit tests (node --test)
android/        Capacitor Android project
```
