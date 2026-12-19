# Clipso v1.0.4

A stability release. If you're on 1.0.3, please update: 1.0.3 can quit and then crash when you close the license or settings window.

## Fixed

- Closing the Activate License or Settings window no longer quits Clipso, and Clipso no longer "quits unexpectedly" the next time you open it.
- The menu bar menu shows "Pro License Active" as soon as you activate, instead of still offering "Activate License".
- Right-clicking the menu bar icon opens the menu reliably, right under the icon.
- The OK button on the "License Activated" screen closes the window.
- Clipso runs as a menu bar app again, with no Dock icon, and reports its version number to macOS.

## Privacy

- Copied text is no longer written to a debug file in /tmp or to the system log. On first launch, 1.0.4 deletes the leftover file (/tmp/clipboard_monitor_debug.txt) that earlier versions created.

## Free and Pro

- AI features now need Clipso Pro: Smart search, context scores, related items, tag suggestions and relevance sorting. Free search is keyword search. Earlier versions gave free users Smart search by mistake. Manual tags stay free.
- Free users see a small "Get Pro" line at the bottom of the popover. It makes no network calls and tracks nothing.
- Buy buttons open Clipso's current checkout: $29.99 lifetime or $7.99 a year.

## Updating from 1.0.3

- Clipso doesn't update itself yet. Quit Clipso from its menu, download 1.0.4, drag it into Applications and choose Replace.
- If macOS asks whether Clipso may use a saved item in your keychain, choose Always Allow so your Pro license stays active.
