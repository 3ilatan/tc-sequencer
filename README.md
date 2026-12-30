# tc_Sequencer: a Trimble Connect 3D Viewer extension

MW

This extension runs as a side panel inside the Trimble Connect for Browser 3D Viewer. You use it to:

1. **Record** an erection sequence by clicking objects in the order they'll be installed.
2. **Read** a sequence from a CSV schedule you already have. Rows are matched to objects by **GUID** first, then by **Mark**. With **Auto-assign on select** turned on, clicking an object looks it up in the schedule and gives it the right sequence. You can combine the two: record a rough order, then read a schedule to apply the official IDs.
3. **Play** the build: build up from empty, or show future steps hidden or ghosted. The current step is highlighted, and finished steps are coloured by phase or by data such as Type or Weight. Export the animation as an MP4.
4. **Write** the sequence out as a CSV with the columns you choose, to share it or import it into Tekla or Revit.

---

## 1. Host the files

The extension is a static web page, so there is no build step and no server code. Put the whole folder on any **HTTPS** host. Some options:

- **GitHub Pages**: push the folder to a repo and turn on Pages. You get a URL like `https://<org>.github.io/tc-sequencer/`.
- An Azure Static Web App, an AWS S3 bucket behind CloudFront, Netlify, or your company web server.

Then edit `manifest.json` and replace `https://YOUR-HOST/tc-sequencer/` with your real URL in `url`, `icon` and `infoUrl`.

> To try it before hosting, run `python -m http.server` in the folder and open `http://localhost:8000/index.html?mock`. This starts a demo mode with a fake 2-storey timber frame and a fake property-set service.

### Updating the hosted copy
Every file reference carries a version number, like `js/app.js?v=1.2.0`, and the panel shows the running version next to the object and step counts. Before you upload a new version, run `python tools/set_version.py <new version>` so browsers fetch fresh files instead of mixing cached old ones with new ones. To upload, delete the `tc-sequencer` folder in the repo, then drag the whole folder onto GitHub's **Upload files** page. Allow about 10 minutes before every browser picks up the new `index.html`.

## 2. Install it in Trimble Connect

1. Open a project in Trimble Connect for Browser and go to **Settings → Extensions** (some versions call it Apps & Capabilities).
2. Choose **Add custom extension** and paste the URL of your `manifest.json`.
3. Open a model in the **3D Viewer**. **MT_Sequencer** now appears in the viewer's extension side panel.

## 3. Workflow

### Layers: group the model first
The **Layers** tab starts with Steel, Walls, Beams, Hardware and Roof. Rename, recolour, add or delete them as you like. An object sits on one layer at a time.

- **Fill a layer:** select objects in the 3D view and press **+ Selected**. To do it in bulk, open **Add objects by property**, choose a property such as `MT.Type` or the object class, press **Read values from the model**, tick the values and press **Add to layer**.
- **Select** selects everything on the layer, **Only** shows just that layer, and **Hide** turns it off. **Show all** resets the view.
- **Sequence ›** opens the Record tab on that layer. Step numbers start at 1 in each layer, and the layer's prefix is used in the IDs (`ROOF-001`). By default only that layer is shown while you record. Clicking an object on no layer adds it to the layer; objects on other layers are skipped. Undo, Renumber, Clear all and dragging only affect the chosen layer.
- **▲ ▼** set the order in which layers play.
- In the Play tab, **What to play** offers all layers one after another, all layers together by step number (for a sequence that jumps between layers), or a single layer.
- Layers are saved in your browser, per project. **Share or back up layers** saves them to a file that a teammate can load. Objects without a GUID can't be saved.
- When layers play one after another, the exported CSV's **Order** is the overall build order, and a **Layer** column is included.

### Trucks: plan the loads
- Select pieces in the 3D view: the **Trucks** tab shows their count, total weight, volume and longest and widest piece. Press **New truck** or **Add to truck**. A truck can mix layers, and a piece rides on one truck at most.
- Take pieces off with **✕** beside a piece, or select them and press **− Selected**. Steps recorded inside a truck are removed for pieces that leave it.
- **Weight** is volume × the material's weight per cubic foot. Volume comes from the model when it has one, otherwise from the box around the piece, which is too big for turned or irregular pieces. **Material weights** holds the editable list (Timber 35 and Steel 490 lb/ft³ to start; add species as you need them) and sets the material of each layer. Layers named steel or hardware start as Steel. Select pieces to give them a different material, or type a weight beside a piece to replace the calculated one.
- **Truck capacity, deck size and crane** sets the defaults for every truck and the crane capacity.
- Press **Size** beside a piece to edit its length, width and thickness. Its volume is then exactly length × width × thickness. **Use model size** goes back.
- Each truck has its own capacity, deck length, deck width and load height. Blank boxes use the defaults.
- **Deck fit** checks the longest and widest piece against the deck, and the lowest possible stack height. It doesn't arrange the load.
- **Sequence ›** opens the Record tab on that truck. Only its own pieces can be recorded. In **Play**, choose *All trucks, one after another*.
- **Check every pick** adds the weight of each step plus rigging and compares it with the capacity you entered. These are planning estimates, not a lift plan.

### Pictures and Excel (Write tab)
- Turn the 3D view to any angle, name it and press **Save this view**. Pictures are taken from every ticked view: one per layer, truck or step.
- **Download Excel** makes one workbook with Layers, Trucks, Sequence, Pieces and Pictures sheets. Totals add up the Pieces sheet, so a weight typed there carries through.
- **Download pictures** saves the same pictures as a .zip.

### Record: set the order by clicking
- **Record** tab: set the **Phase / prefix** (for example `L1`) and the **ID format** (`{phase}-{n:3}` produces `L1-001`). Press **Start recording**.
- Click objects in the 3D view in erection order. Each click becomes the next step.
- To put several objects in one step (for example a whole bay of joists or a multi-piece lift), Ctrl-click or box-select them together. You can also tick **Hold step** and click them one by one, then press **Next step ›**.
- If you click an object that already has a sequence, it is skipped. Tick **Re-sequence** if you want to move it.
- **Re-order by dragging** in the list:
  - Drag the **⋮⋮** grip (mouse, pen or touch) to move one object. If several rows are selected, they all move together.
  - Drag the **step number** to move the whole step.
  - Drop on the **top or bottom edge** of a row to make a new step before or after it, or on the **middle** of a row to join that step.
  - Click-recorded steps are renumbered automatically, so IDs always follow the order. IDs that came from a CSV, or that you typed yourself, are kept. A piece split off one of those steps gets a suffix, for example `L1-COL-01-2`.
- **Undo last step**, **Remove selected**, **Renumber** (closes gaps) and inline editing of any ID in the list are all available.

### Record table columns
The list shows **Step** and **Name**, then the columns set in **⚙ Settings → Record table columns**. The defaults are `MT.Phase`, `MT.Level` and `MT.Type`, in that order, from the object's *MT* property set. To change the order, reorder the lines. The Sequence ID isn't a column: hover over a step number to see it. You can also see it in the panel's object card and in the Play tab. Write one property per line as `Set.Property`. The column title is the part after the last dot. The quickest way to add one: select an object, press **Show properties of selected object**, click **+ Column** next to the property, then **Save**. The filter box searches these columns too, and **Download sequence CSV** includes them. The object's Mark isn't a column any more, but it still shows when you hover over the Name, and it's still used to match CSV rows.

### Read: take the order from a CSV schedule
- **Read** tab: drop in a CSV (`samples/schedule_template.csv` shows the layout):

  ```
  GUID,Mark,SequenceID,Order,Phase,PlannedDate
  ,C101,L1-COL-01,1,Level 1,2027-03-01
  ```

  - **GUID** can be in any format: an IFC 22-character GlobalId, a 36-character UUID, or Tekla's `ID…` format.
  - **Mark** is read from the object property listed in **⚙ Settings**. The default is Tekla's *Assembly/Cast unit Mark*, then `Mark` and `Tag`. Use **Show properties of selected object** to pick the right one for your models.
  - Rows that share a SequenceID become **one step** (one lift or pick).
  - **Order** sets the playback order. Without it, steps sort naturally by ID.
- **Choose which objects the schedule updates:**
  - **Only objects already in my sequence:** updates objects you've already sequenced, by clicking or from an earlier schedule. Rows for other objects are skipped and listed in the report. Use this to put the official IDs and order on a sequence you recorded yourself.
  - **Every matching object in the loaded models:** also adds objects that aren't sequenced yet, whenever a row matches them by GUID or Mark. Use this when the CSV is your master schedule, or to build the whole sequence from it. If nothing is sequenced yet, this option is picked for you.
  - With either choice, matched objects take the CSV's values, and sequenced objects that aren't in the CSV are left unchanged. Nothing in Trimble Connect or the model file is changed.
- Press **Apply schedule**. It matches and applies in one step, then reports what changed: rows that matched nothing, marks shared by several objects, and skipped rows. If the result looks wrong, for example because a column was picked incorrectly, press **Undo** to put your sequence back exactly as it was.
- **Auto-assign on select**: with a schedule loaded, selecting objects in the 3D view assigns their sequence immediately.

### Play
**Playback: Hide future steps, ghost past steps** (default) highlights the current step, ghosts earlier steps and hides everything else. Set how faint the past steps are with **Ghost opacity**.

**Playback: Build up from empty** starts with every object hidden. Each step adds its objects (highlighted), earlier steps stay shown, and future steps and unsequenced objects stay hidden. It uses Trimble Connect's *show only these objects* with exactly the objects built so far, so nothing appears early. **Custom** lets you choose how future and unsequenced objects look (hidden, ghosted or unchanged).

Use ▶ to play, step with ◀ and ▶|, or drag the slider. **Built objects** can be coloured by phase, left in their original colour, or coloured by data. With **Colour by data…**, pick any field:
  - **Schedule (CSV):** any column of the schedule you applied, such as Type or Weight. Every column of the CSV is now kept with each object.
  - **Model properties:** for example `MT.Type`.
  - **Sequence values:** phase, Sequence ID or planned date.

  Text values get one colour each. Numbers with more than six different values, like weights, get a light-to-dark scale. **Colours** lets you force either style. A legend under the options shows what each colour means, and objects with no value are grey. Video export uses the same colours.

  **Unsequenced objects: Hidden** uses Trimble Connect's own *show only these objects* with the sequenced objects. If the viewer can't do that, the extension hides every other object one by one, keeping the containers your objects sit in, like assemblies and storeys. **Ghosted** objects (unsequenced or future steps) are drawn in light grey. The **Ghost opacity** slider (2–60%, default 15%) sets how see-through they are. Lower values are more transparent. Tick **Zoom to each step** to have the camera follow the build. Each step is framed in **one camera move**, aimed at the centre of the step, with no zoom-in-then-out:
  - **Camera angle:** *Current view* keeps whatever angle the 3D view has, so you can orbit and the next step uses the new angle. *Saved angle* always uses the angle you stored with **Save current angle**: orbit the 3D view to the angle you want, then press it. **Preview** frames the whole sequence from the saved angle.
  - **Distance:** *Tight* just fits the step. *Medium*, *Wide* (default) and *Very wide* stand 1.5×, 2× and 3× further back for more context.
  - **Camera move:** *Cut* (default) jumps straight to each step. *Glide* makes one smooth move. Video export always cuts, so every frame is sharp.

### Export a video
- In the **Play** tab, set the playback options and position the camera in the 3D view, then choose a resolution (720p or 1080p) and a time per step, and press **Export MP4**.
- The extension steps through the sequence, captures the 3D view at every step, and makes an H.264 (Main profile) MP4 that plays in the Windows Media Player and Films & TV apps, QuickTime, PowerPoint and on phones. Browsers package H.264 differently (Firefox leaves out the MP4 stream header), so `js/h264.js` repackages the output to the strict MP4 layout these players need. It also builds a correct decode timeline when the encoder uses B-frames, which Windows' H.264 encoder does under Firefox. A caption band can show the Sequence ID, the step's object names, phase, date and progress. Object names are summarised: identical objects are counted, like `GLULAM COLUMN 300x300 ×2`, and mixed steps list the first two names with `+N more`. The video starts with a 1 s intro and holds the last step for 2 s.
- Leave the 3D view alone while it records. A preview opens when it's done, and the file downloads straight away. If your browser blocks the download inside Connect, right-click the preview and choose **Save Video As**.
- You need a current Chrome, Edge or Firefox. On older browsers it falls back to a WebM file.

### Write: export and share
The Write tab exports your sequence as a CSV. To share a sequence with a teammate, send them the CSV. They load it with **Read**, choosing *Every matching object in the loaded models*. Your own work is saved automatically in your browser, per project.

- **Download sequence CSV** writes one row per sequenced object, in build order. Open **Columns to include** to choose the columns:
  - **Sequence data:** GUID, IFC_GUID, Mark, Name, SequenceID, Step, Order, Phase, PlannedDate, WrittenToConnect.
  - **Model properties:** every property found on your model objects, grouped by property set. Use the search box to find one, and **All / None** to tick a whole group.
  - Sequence columns come first, then model properties in the order you ticked them. Model property headers are `Set.Property`, for example `MT.Level`. An object without a property gets a blank cell.
  - Your choice is remembered. To load the file back in the Read tab, keep **GUID** (or **Mark**) and **SequenceID** ticked.

Your work in progress is also saved automatically in your browser for each project.

## 4. Notes and limits

- **Marks aren't always unique.** Identical Tekla assemblies share a mark, so a mark-only CSV row tags *all* of them, and the Match report lists these cases. Use GUIDs when identical pieces need different sequences.
- **Assembly vs part selection.** If assembly selection is on in the viewer, one click selects every part of the assembly, and they all land in the same step.
- GUIDs come from the viewer's external object IDs. For IFC models these are stable across model versions, so a sequence carries over to the next revision.

## Files

```
manifest.json        Extension manifest (edit the URLs)
index.html           Panel UI
css/app.css
js/app.js            UI and workflow
js/camera.js         Camera framing maths for zoom to each step (unit-tested)
js/video.js          MP4 export (WebCodecs + vendored mp4-muxer, MIT)
js/h264.js           Repackages H.264 for strict players (unit-tested)
js/vendor/           mp4-muxer library
js/tc.js             Workspace API wrapper (selection, properties, colour/visibility)
js/trucks.js         Weights, truckloads, deck fit and crane picks (unit-tested)
js/workbook.js       Excel workbook (uses vendored ExcelJS, MIT)
js/zip.js            Zip writer for pictures (unit-tested)
js/seqcore.js        Pure logic: GUID conversion, CSV, matching, steps (unit-tested)
js/mock.js           Local demo viewer (only loads with ?mock or outside Connect)
tools/set_version.py Stamps a version on all file references (run before uploading)
tools/build_demo.py  Bundles a single-file demo page into dist/demo.html
samples/schedule_template.csv
tests/seqcore.test.mjs   Run with: npm test (also trucks.test.mjs)
```
