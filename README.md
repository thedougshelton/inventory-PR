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

1. **On the computer**, choose the branch and audit type at the top, then enter your initials. In **Start Here**, check that **Computer view** is selected. Open **Audit Setup & Management** and click **Choose SiteLink File**. Select the Excel or CSV file and check the count. Click **Send List to Phone** and wait for confirmation.
2. **On the phone or tablet**, choose the same branch and audit type, enter your initials and check **Phone view** in **Start Here**. Tap **Get List from Computer**, verify the file and count, then tap **Start Scanning**.
3. **Save each container** with **Confirm & Save** for a photo scan or **Save Entry** for a typed number. When you pause or finish, tap **Save Scans to Cloud**. Wait for **Cloud save complete** and check the count. Unfinished entries and scan drafts stay on this device.
4. **Back on the computer**, click **Get Scans from Phone**. Check the date, list name and counts before confirming. This replaces the audit on this computer, including its list, scans, notes, photos and editing lock. Click **Review Scans**, then **View Final Report**. Use **Final Export + Lock** when finished.

For a revised SiteLink file, choose **Change SiteLink File**, send it, then tap **Update List from Computer** on the phone. Loading just the list keeps the existing entries and photos. The app saves a recovery copy before replacing a list. Occupied and vacant audits have separate lists.

The browser remembers your view. You can switch in **Start Here** or **Audit Setup & Management** without changing your audit.

## Big Entry Mode

Tap **Big Entry Mode** for larger controls. Check the size, condition and status for every container. They carry over to the next entry. To add a new note, select **Exit Big Entry Mode**. If you switch back before saving, the note stays visible with your draft.

For camera scans, fit the number in the green box and tap **Scan Cropped Photo**. Compare all six characters with the photo. If automatic reading fails, type the number in the review field. Tap **Confirm & Save** once. For a permanent photo attachment, use the separate photo controls for the saved entry.

If interrupted, reopen the same audit on the same device and resume the unfinished scan. If cloud saving fails, keep your local audit and retry. Avoid loading an older cloud copy over newer work.

## Scanning offline on an iPhone

1. Open the installed app or website while online. Check the branch and audit type, load the SiteLink list and wait for **Ready offline**. If the app shows **Offline manual entry only**, reconnect before relying on the camera reader.
2. After **Confirm & Save** or **Save Entry**, wait for the container number and **on this device**. While **Saving** is visible, leave the app open. A saved scan draft still needs your confirmation.
3. Reopen the same website or Home Screen app on the same phone and choose the same audit. Check **Active Entries** and **Last Container Number**. If **Resume Unfinished Scan** appears, verify the photo and number before saving.
4. When connected again, tap **Save Scans to Cloud** and wait for **Cloud save complete**. Reconnecting alone does not upload anything.

Use a regular browsing session. Keep this site's data and enough free space on your phone. The app requests persistent storage when supported, but the browser decides whether to grant it. For a separate offline copy, use **Backups & Recovery → Download Full Audit Backup** and save the file in Files.

## Save indicators and storage warnings

- **Saving on device…** means the write is still in progress. Keep the app open.
- **Saved on device · Cloud save needed** means your entries are stored on this device. Offline, the badge says **Cloud not updated**.
- **Back online** reminds you to upload when ready. **Go to Cloud Save** takes you to the button. **Later** dismisses the reminder. Neither sends records. Tap **Save Scans to Cloud** and wait for confirmation.
- **Saved to Cloud** applies to saved entries. An unfinished draft stays on this device.

Big Entry Mode warns when an audit reaches 80% of the cloud upload limit or when the browser reports at least 85% of its storage in use. Use **Go to Full Audit Backup** to keep a separate copy before attaching more photos. A backup over the cloud limit stays on the device until you export it.

## Finishing safely

To scan more after locking, use **Unlock Editing** in **Complete Audit**. Export again when finished. Before clearing a completed audit, check the final Excel file and use **Download Full Audit Backup** in **Backups & Recovery**. Clearing is optional. It keeps the SiteLink list and a recovery copy on this device. If you see an **OVERWRITE** prompt, cancel unless you have verified which cloud audit you intend to replace.

## Automated checks

With Node.js 24+, Playwright and Chromium installed, run `node --test tests/inventory.test.cjs tests/list-cloud.test.cjs` from the project directory. The tests use fresh browser contexts, sample records and an in-memory cloud service. They do not require a live PIN or a running preview.

On Node.js 24.4+, run `node --test tests/offline-reopen.test.cjs` for the offline restart check. It uses a disposable profile, stops its local server and reopens the app three times. Set `INVENTORY_WEBKIT=1` to run the same test with Playwright WebKit and its iPhone 15 profile.

Run `node --test tests/responsive.test.cjs` for Android phone, foldable and tablet profiles in Chromium. Set `INVENTORY_WEBKIT=1` and run it again for iPhone and iPad profiles in WebKit. The profile names were tested with Playwright 1.66.0. Both runs check portrait and landscape layouts, with extra cases for enlarged text, narrow screens and simulated display cutouts. They use synthetic records and browser emulation. Physical camera capture, system keyboards and manufacturer browsers still need real-device checks.

## List notifications

After a PIN-confirmed cloud load or save, the updated cloud function grants that browser permission to check the selected list's time and count for 30 days. The phone view checks when the app opens, returns to the foreground, reconnects or changes audit types. **Remind Me Later** postpones that version for one hour. Loading the list still requires the PIN and confirmation.

Automatic checks require both the updated app and the updated `inventory-cloud` function. Older functions support manual list transfers without the automatic notice. No table migration is required for this feature.
