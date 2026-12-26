# Inventory PR

## Start the local preview in Codex

1. Select **Inventory - PR** in the Codex sidebar and open a local chat in that project. Start a local chat if you need one.
2. Choose **New tab → Terminal** or press **Ctrl + backtick** (the key below Esc).
3. Run this command in the project terminal.

   ```powershell
   powershell.exe -NoProfile -File .\.codex\environments\launch-inventory.ps1 -Port 5188
   ```

4. When the terminal prints the preview address, open it in the Codex browser. [Open Inventory PR](http://127.0.0.1:5188/)

Keep the terminal running while you test. Press **Ctrl+C** in that terminal to stop the preview.

## Standard audit workflow

1. **On the computer**, choose the branch and audit type at the top, then enter your initials. In **Start Here**, check that **Computer view** is selected. Open **Audit Setup** and click **Choose SiteLink File**. Select the Excel or CSV file and check the count. Click **Send List to Phone** and wait for confirmation.
2. **On the phone or tablet**, choose the same branch and audit type, enter your initials and check **Phone view** in **Start Here**. Tap **Get List from Computer**, verify the file and count, then tap **Start Scanning**.
3. **Save each container** on your device. For a photo scan, compare all six characters with the label, correct any mistakes, then tap **Confirm & Save**. For a typed number, tap **Save Entry**. When you have internet access and are ready to send your scans, tap **Save Scans to Cloud**. Wait for **Cloud save complete** and check the count. Unconfirmed camera scans stay in the open page only.
4. **Back on the computer**, click **Get Scans from Phone**. Check both session names, the date, list name and counts before confirming. If you see **SiteLink lists differ**, compare the example numbers and size differences. Cancel if the phone used a different list than you expected. Confirming replaces the audit on this computer, including its list, scans, notes, photos and editing lock. Click **Review Scans**, then **View Final Report**. Check the report, choose **Continue to Export & Lock**, then select **Final Export + Lock** to download the Excel file and lock the audit.

For a revised SiteLink file, open **Audit Setup → List options → Change SiteLink File**, send it, then tap **Update List from Computer** on the phone. Loading just the list keeps the existing entries and photos. The app saves a recovery copy before replacing a list. Occupied and vacant audits have separate lists.

Choose the same audit on both devices. The app checks file names, sheet names, report labels and saved audit types for a conflicting audit. It also looks for Occupied and Vacant titles above a recognized unit column, including headings such as **SiteLink - Vacant Units** and **Occupied Units as of July 15, 2026**. Use a filename with the audit type and date each cycle. If the file has no clear audit label, verify its type, count and a few container numbers before accepting it.

When a phone has no list, entries or drafts and still uses the default session name, accepting a new list also picks up the computer's custom session name or refreshes the default date. Check any proposed name in the confirmation. Loading a list leaves a custom name on the phone or an audit in progress alone.

If an older list is blocked, keep your scans and leave both clear controls alone. In **Audit Setup** on the computer, choose the correct SiteLink file, check the count and select **Send List to Phone**. Confirm replacement of the blocked list. On the phone, select the same audit and use **Get List from Computer** or **Update List from Computer**. Only the reference list changes. The app keeps a recovery copy on the device and archives a blocked cloud list before correcting it. A blocked list stays out of comparisons, exports and cloud saves.

The company uses `000008`, `000012` and `000016` when no truck container number is assigned. The app skips every occurrence of these placeholders in the unit column and counts each actual container once. It matches numbers such as `D12345*` to `D12345`. The **Full Uploaded Document** sheet keeps the original rows and markings.

Use a fresh SiteLink file for each audit. If you intentionally reuse a previous final Excel report, **Choose SiteLink File** reads only its **Full Uploaded Document** sheet. Check the date and count before confirming. The previous scans, photos and deletions stay out of the new list. If the report has no saved list, choose the original SiteLink file.

For manual entry and edits, use the actual number on the container. The app blocks the three unassigned placeholders as new container numbers and keeps your draft available for correction.

The browser remembers your view. You can switch in **Start Here** or **Audit Setup** without changing your audit. After sending the list, leave the computer open or return later. **I’m Back from Scanning** takes you to **Get Scans from Phone**. Wait for the phone to confirm the cloud save before loading.

## Checking progress

**Containers on List** counts unique containers in the SiteLink file. **Active Entries** counts all saved, undeleted entries. **Review Scans** opens **Inventory Review**, where the progress bar counts only listed containers you have scanned.

**Found — Not on List** shows containers you recorded that are absent from the uploaded SiteLink list. These entries stay in your audit and appear on the **Scanned But Not On Inventory** worksheet in Excel. Check them even when the progress bar is full. **Still to Scan** counts listed containers you haven't recorded yet.

Review size mismatches before exporting. Sizes the app cannot compare are marked as unchecked. If SiteLink has conflicting size columns, choose the correct one in the preview. Re-upload the original file if an older saved source sheet has already lost leading zeros.

Under **Inventory Review**, expand **Summary Totals**, **Active Entries** or **Deleted Entries**. Search by container number or browse 50 entries per page. Your workbook and backups still include all entries. On either device, expand **Final Inventory Report** below **Deleted Entries** in **Inventory Review** to check the results. Finish in **Export & Lock** on the computer.

On your phone, **Continue Scanning** takes you back to Container Entry. While offline, the app keeps the focus on scanning. Once connected, tap **Save Scans to Cloud** to send your saved work. Returning online never uploads scans automatically.

**Import Entries Only** is for existing scans with a number, size, condition, status and entry time. Use **Choose SiteLink File** for the expected list. Use **Restore From Backup File** with a full JSON backup to restore the entire audit.

If the import preview reports duplicate column names, check the spreadsheet and keep one column for each field. Save any unfinished entry before restoring a full backup or a device copy. You can cancel at the preview. After confirming, wait for the result before closing the app.

Older full backups can contain a deleted entry and a later scan of the same container. The app keeps both when they have different entry numbers. A file missing an inspection or its time cannot be restored safely. Keep the original and choose another copy. When restoring from Cloud Save History, check the incoming counts. Some older versions contain only a SiteLink list.

Check the date and count before accepting a cloud list. Some older lists included unassigned placeholders in the count. The confirmation identifies those rows and shows the usable count. If the count or date looks wrong, cancel and send a fresh SiteLink file from the computer. Loading a list keeps your saved scans.

A dimension such as “8 ft × 16 ft” is ambiguous. The app uses a separate length column when available and otherwise marks the size as unchecked. CSV dates without times keep their calendar day.

## Big Entry Mode

Tap **Big Entry Mode** for larger controls. Enter your initials and check the size, condition and status for every container. These choices carry over to the next entry. Add optional notes before scanning or typing the number. The app requires exactly six letters or numbers and leaves overlong entries visible for correction.

For a live camera check, tap **Scan Multiple Frames**. Center one complete number in the green box, select **Vertical Box** for a stacked or sideways label and hold still while you tap **Capture 3 Frames**. The camera stops after capturing two or three distinct frames. Adjust the crop if needed, then tap **Scan 2 Frames** or **Scan 3 Frames**. If live preview is unavailable, use **Scan With Camera** or **Choose Photo to Scan** and tap **Scan Cropped Photo**. Both options work without the PC or internet once the app says **Ready offline**.

Camera numbers start with B, C, D, 3, 7 or 8 and have exactly five more digits. The reader checks the whole label and the six individual character shapes independently of SiteLink. It never fills in a missing D. Manual entry and file import still accept previously supported formats.

- **High confidence** means that multiple frames and the shape checks agree. Always compare the suggestion with the actual container.
- **Needs review** can mean a single photo, a quality warning or a disagreement. A question mark flags a character to check. If any character is disputed, the app withholds the suggestion. Retake the photo or type the full number after checking it in person.
- **Unable to verify** means the reader could not verify a full number. Move closer, avoid glare and try again or enter the number yourself.

Check the enlarged crop against the actual label. If all six characters match a suggestion, tap **Use** followed by the displayed number, then **Confirm & Save**. You can also type the number yourself. A suggestion alone never saves an entry. If the readings disagree, retake the photo or verify the number in person. Keep a verified number even when it is missing from SiteLink. It will appear under **Found — Not on List**. To keep a permanent photo attachment, use the separate photo controls for the saved entry.

**Learn these character shapes** is optional and starts unchecked on each review. When the reader can separate six shapes, you can opt in after checking the label. Only a successful **Confirm & Save** adds examples for this audit type in this browser. The reader keeps small, individually labeled shape samples grouped by character, up to 32 per character. It does not store the source photo or number sequence for training or include the examples in cloud saves or backups.

## Optional second read with PC AI

1. On the Windows computer with Ollama and the local `gemma4:12b` vision model, open **Start Inventory Camera AI.cmd** in the Inventory PR folder. It uses Node.js 22.14 or newer, including the Codex desktop runtime. Leave the PC awake and the window open.
2. On your phone, open **Container Entry → Second read with PC AI (optional)**. Enter the temporary code shown in the PC window and tap **Connect to PC**. Keep it private to one device. Anyone with the code could receive label crops during that session. The code is separate from your audit PIN. Closing the window ends the link, and the code expires after eight hours. Pair again after reloading the page.
3. After **Scan Cropped Photo**, tap **Check with PC AI** before selecting a number. Both devices need internet for this check. Wait for the result or tap **Stop PC check** to continue locally. Stopping ignores any later answer. If the readers disagree, the suggestion is withheld. When only the PC can read the label, compare it with the original and type the number yourself. Always check all six characters before confirming.

The PC command does not open a network port. The devices use the existing Supabase Realtime service to relay encrypted messages. The app sends a compressed image of just the green box and its orientation only when you request a check. The reader has no access to the audit PIN, uploaded list, entries or notes. It does not write photos to files or the audit database. Leave other information outside the box. Closing the page drops the pairing. Scans are never queued for AI when offline. Use **Save Scans to Cloud** separately to send confirmed entries.

Open **Last 10 Entries** under **Container Entry** in either regular or Big Entry Mode. On the row for the container you want, tap **Edit** to make a correction, then **Save Edit**. Tap **Take Picture** on that row to save a photo directly to that entry. If it already has a photo, **Replace Picture** asks for confirmation first.

Keep the page open until you confirm and see the entry saved. Closing it first means you must retake a new scan. You can still resume drafts saved by older versions. If cloud saving fails, keep your local audit and retry. Avoid loading an older cloud copy over newer work.

## Scanning offline on an iPhone

1. Open the installed app or website while online. Check the branch and audit type, load the SiteLink list and wait for **Ready offline**. If the app shows **Offline manual entry only**, reconnect before relying on the camera reader.
2. After **Confirm & Save** or **Save Entry**, wait for the container number and **on this device**. While **Saving** is visible, leave the app open.
3. Reopen the same website or Home Screen app on the same phone and choose the same audit. Check **Active Entries** and **Last Container Number**. If **Resume Unfinished Scan** appears, check **Last 10 Entries** first. If the container was already saved, skip the duplicate. Otherwise verify all six characters against the photo before saving.
4. When connected again, tap **Save Scans to Cloud** and wait for **Cloud save complete**. Reconnecting alone does not upload anything.

Use a regular browsing session. Keep this site's data and enough free space on your phone. The app requests persistent storage when supported, but the browser decides whether to grant it. For a separate offline copy, use **Backups & Recovery → Download Full Audit Backup** and save the file in Files.

## Save indicators and storage warnings

- **Saving on device…** means the write is still in progress. Keep the app open.
- **Saved on device · Cloud save needed** means your entries are stored on this device. Offline, the badge says **Cloud not updated**.
- **Awaiting cloud save** counts new or changed scans and deletions since the last confirmed cloud save or load. A changed photo counts as a change to its scan. The count appears below the inventory totals in both views. If an older version left no record of which scans were sent, the count resumes after the next confirmed save.
- **Back online** reminds you to upload when ready. **Go to Cloud Save** takes you to the button. **Later** dismisses the reminder. Neither sends records. Tap **Save Scans to Cloud** and wait for confirmation.
- **Saved to Cloud** applies to saved entries. An unfinished manual draft stays on this device. New camera work stays in memory until you confirm.

Big Entry Mode warns when an audit reaches 80% of the cloud upload limit or when the browser reports at least 85% of its storage in use. Use **Go to Full Audit Backup** to keep a separate copy before attaching more photos.

The app adjusts the size of each new unit photo to the remaining upload space. If the audit would still be too large for a cloud save, choose **Cancel** to keep the entry unchanged or keep the new photo on this device and download a full JSON backup. Existing photos and camera scans are left alone.

## Automatic recovery copies

Every 25 new scans or typed entries saved on this device, the app saves a local recovery copy, even offline. Under **Backups & Recovery → Recovery Copies on This Device**, you can choose from the two most recent automatic copies and up to five manual or safety copies for the selected audit. Each confirmed entry still saves locally right away. No automatic copies go to the cloud.

When you load a cloud audit or list, import a file, or restore a backup, the app saves a copy of the previous audit as part of the same operation. If the device cannot finish saving, your previous audit and recovery copies stay in place.

If there isn’t room for the extra copy, the app retries the entry alone. Check the device save message and download a full JSON backup. Local recovery copies share the browser’s storage and can be lost if you clear its data or lose the phone.

Restoring a full backup file, a device copy or a prior version from **Cloud Save History** changes only this device. If a cloud audit already exists, the next manual cloud save asks before overwriting it. Cancel if the cloud copy may contain scans you still need. Keep a separate JSON backup before comparing versions.

When restoring a device copy, the app saves your previous audit and replaces the working records in a single transaction. If storage fills up, both the current audit and the copy you selected remain available. If the app flags damaged records, download the original data before deciding whether to keep the readable records.

## Finishing safely

### Start fresh on your phone without exporting

1. Exit **Big Entry Mode**. In **Phone view**, check the branch and audit type. If you need the saved scans on your computer, use **Save Scans to Cloud** and wait for confirmation first.
2. Open **Clear Audit on This Device** at the bottom. Check the audit name, counts and any warnings about unsaved work.
3. Type **CLEAR**, tap **Clear Audit on This Device** and confirm the audit name. This works offline. No Excel export or lock is required.

This removes the selected audit’s active and deleted entries, photos, notes, drafts and SiteLink list from this browser on this phone or tablet. Your other audit, computer and cloud copies stay unchanged. The reset saves and verifies a device recovery copy before committing. If verification fails, nothing is cleared.

To undo it, open **Audit Setup → Backups & Recovery → Recovery Copies on This Device**, choose **Before Device Reset** for the same audit and restore it. The device keeps up to five manual or safety copies. Save a separate full backup for longer retention.

If a copy includes an unfinished scan, the app protects that copy while restoring the draft. If storage runs out or the app closes mid-restore, check available space and retry from the same copy. Keep the browser's site data intact. If the unfinished entry and audit still match, the app can offer to restore just the missing scan photo and number. If the inspection settings could not be saved, the app stops before attaching that photo. For older copies without saved inspection settings, check size, condition and status before confirming the scan.

### Clear entries after exporting and keep the SiteLink list

Exit **Big Entry Mode** and check the selected audit. This option keeps your uploaded list.

1. In **Phone view**, tap **Open Export & Lock in Computer View** under **Clear Completed Audit**. If you’re already in **Computer view**, open **Export & Lock**.
2. Tap **Final Export + Lock** and check the Excel report. **Clear Completed Audit** opens automatically below it.
3. To remove the entries, type **FINISHED**, tap **Clear Entries on This Device** and confirm. To keep the audit, leave it as it is.

The app saves and checks a recovery copy on this device, even offline. If that check fails, your entries and photos stay in place. If there’s an unfinished entry or scan, the app asks whether to carry it into the next audit. Cancel to keep the current audit intact.

To undo a clear, go to **Audit Setup → Backups & Recovery → Recovery Copies on This Device**, choose **Before Finished List Clear** and restore it. Switch back to **Phone view** before scanning again.

To remove just the SiteLink list, open **Clear Uploaded Document** below **Clear Completed Audit** on your phone or computer. Check the file name and container count, tap **Clear Document on This Device** and confirm. The app saves a recovery copy as part of the same operation. If it fails, the document and existing copies stay in place. Scans, notes, photos, the original file and cloud data stay unchanged. The same action is available in **Audit Setup → List options → Remove List** on the computer.

**Download Locked Backup (Optional)** saves a separate JSON file you can keep on another device. The automatic recovery copy lives in this browser and can be lost if the device or its browser data is lost.

Excel exports include photos the browser can open. For older image formats the app creates a JPEG copy for Excel and keeps the original in the JSON backup. If a photo cannot be read, the app names the affected entry and stops before locking. Save a JSON backup before replacing any photo.

To scan more after locking, use **Unlock Editing** in **Export & Lock**. On a phone this brings you back to **Container Entry**. Export again when finished. **Download Excel Again** gives you another copy of an unchanged locked report and keeps the existing cloud save confirmation. If you see an **OVERWRITE** prompt, cancel unless you have verified which cloud audit you intend to replace.

## Automated checks

With Node.js 24+, Playwright and Chromium installed, run `node --test tests/inventory.test.cjs tests/list-cloud.test.cjs tests/device-reset.test.cjs` from the project directory. The tests use fresh browser contexts, sample records and an in-memory cloud service. They do not require a live PIN or a running preview. They exercise the Supabase function in this repository. Check the deployed function separately before relying on server-side safeguards.

To repeat the app checks, run `node --test tests/inventory.test.cjs` with `INVENTORY_WEBKIT=1` for WebKit or `INVENTORY_FIREFOX=1` for Firefox. With both flags unset, set `INVENTORY_BROWSER` to the path of a local Chrome or Edge executable.

On Node.js 24.4+, run `node --test tests/offline-reopen.test.cjs` with the same browser settings for the offline restart check. It uses a disposable profile, stops its local server and reopens the app three times. WebKit uses the iPhone 15 profile. On Firefox and Windows WebKit the test simulates the offline indicator with the server shut down because Playwright's offline switch can block cached resources or local photo reads.

Run `node --test tests/responsive.test.cjs` for Android phone, foldable and tablet profiles in Chromium. Set `INVENTORY_WEBKIT=1` and run it again for iPhone and iPad profiles in WebKit. The profile names were tested with Playwright 1.66.0. Both runs check portrait and landscape layouts, with extra cases for enlarged text, narrow screens and simulated display cutouts. They use synthetic records and browser emulation. Physical camera capture, system keyboards and manufacturer browsers still need real-device checks.

## List notifications

After a PIN-confirmed cloud load or save, the updated cloud function grants that browser permission to check the selected list's time and count for 30 days. The phone view checks when the app opens, returns to the foreground, reconnects or changes audit types. **Remind Me Later** postpones that version for one hour. Loading the list still requires the PIN and confirmation.

Automatic checks require both the updated app and the updated `inventory-cloud` function. Older functions support manual list transfers without the automatic notice. No table migration is required for this feature.
