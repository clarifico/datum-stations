# Minnesota climate normals, kept in git

286 weather stations in Minnesota with NOAA's 1991–2020 climate normals (elevation, yearly
precipitation, mean temperature, snowfall), kept as a git repository the way
[DATUM](https://agentic-gis.vercel.app) keeps spatial data: one small file per station, so git
can follow every station through its history, and two people's edits to the same station merge
field by field.

The history is a worked example. Nicholas imported the stations; Alice corrected an elevation,
tidied two names and removed a closed station on the `alice` branch; Bob fixed the rainfall at one
station, moved one and added one on `main`; the two were merged. Each version is signed.

## What is here

```
.gitattributes                                  tells git to merge features with the datum driver
stations/dataset.json                           the dataset's name and which field is the id
stations/features/<aa>/<station>.geojson        one station, one line of canonical JSON
tools/datum.mjs                                 the datum command (Node 18+ and git, nothing else)
```

* Each feature file is [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) canonical JSON, so its
  SHA-256 is the station's content hash and the same station always gives the same bytes.
* `<aa>` is the first two hex digits of the SHA-256 of the station id, to keep folders small.
* Signatures are git notes on `refs/notes/datum`. Fetch them with
  `git fetch origin refs/notes/datum:refs/notes/datum`.

## Open it in the browser

On DATUM's [Governance and trust](https://agentic-gis.vercel.app/tools/trust) page, History tab, choose **Open a dataset kept in git**, or paste
this repository's address into **Open from a git repository**. The site reads the history, rebuilds
every version and checks every hash and signature in your browser.

## Try a merge yourself

Everything below happens in your own copy; nothing is sent back here.

```
git clone https://github.com/clarifico/datum-stations
cd datum-stations
node tools/datum.mjs init
```

`init` sets up the merge driver for this clone (git does not copy drivers when it clones).

**Two people, two fields, no conflict.** One branch renames the Minneapolis–St Paul airport station,
another changes its snowfall:

```
git switch -c tidy-name
node tools/datum.mjs set stations USW00014922 "name=Minneapolis-St Paul Airport" -m "Tidied the airport's name"
git switch main
git switch -c snowfall
node tools/datum.mjs set stations USW00014922 snow_cm=131.5 -m "Corrected snowfall at the airport"
git switch main
git merge tidy-name
git merge snowfall -m "Merged the snowfall fix"
node tools/datum.mjs diff stations HEAD~3 HEAD
```

Both changes arrive. Plain git would have stopped with a conflict, because both branches changed the
same file; the datum driver sees two different fields.

**Two people, one field: a real conflict.**

```
git switch -c warmer
node tools/datum.mjs set stations USW00014922 temp_c=8.4 -m "Warmer"
git switch main
node tools/datum.mjs set stations USW00014922 temp_c=8.1 -m "Cooler"
git merge warmer
node tools/datum.mjs status
node tools/datum.mjs resolve stations USW00014922 --take theirs
git commit -m "Took the warmer reading"
node tools/datum.mjs verify
```

`status` shows the one clashing field with both values and the original; `resolve` settles it.

**Your own data.** Any GeoJSON FeatureCollection whose features have an id field:

```
git init my-data && cd my-data
node ../datum-stations/tools/datum.mjs import parks.geojson --dataset parks --id park_id -m "First version"
```

Run `node tools/datum.mjs` with no arguments for every command.

## Sources

Station values: NOAA National Centers for Environmental Information, U.S. Climate Normals 1991–2020
(public domain). The edits on `alice` and `main` are a demonstration, not corrections to NOAA's data,
and the signatures come from a key made for this example.
