import SwiftUI
import AppKit
import CoreData
import Carbon

// MARK: - Main App Entry Point
@main
struct ClipsoApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate
    let persistenceController = PersistenceController.shared

    var body: some Scene {
        Settings {
            SettingsView()
                .environment(\.managedObjectContext, persistenceController.container.viewContext)
        }
    }
}

// MARK: - App Delegate (Manages Menu Bar & Global Shortcuts)
class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    var statusItem: NSStatusItem?
    var popover: NSPopover?
    var clipboardMonitor: ClipboardMonitor?
    var eventMonitor: Any?

    // Retain windows to prevent deallocation
    var settingsWindow: NSWindow?
    var licenseWindow: NSWindow?
    var upgradeWindow: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        print("🚀 Application launching...")

        // Request necessary permissions
        requestAccessibilityPermissions()

        // Create menu bar item
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)

        if let button = statusItem?.button {
            button.image = NSImage(systemSymbolName: "doc.on.clipboard", accessibilityDescription: "Clipso")
            button.action = #selector(handleStatusItemClick)
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
            button.target = self
        }

        // Create popover with Core Data context
        let context = PersistenceController.shared.container.viewContext
        popover = NSPopover()
        popover?.contentSize = NSSize(width: 400, height: 500)
        popover?.behavior = .transient
        popover?.contentViewController = NSHostingController(
            rootView: ContentView()
                .environment(\.managedObjectContext, context)
        )

        // Setup license menu
        setupMenuBarMenu()

        // Start clipboard monitoring with a delay to ensure everything is set up
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self = self else { return }
            print("🔍 Starting clipboard monitor...")
            self.clipboardMonitor = ClipboardMonitor(context: context)
            self.clipboardMonitor?.startMonitoring()
        }

        // Register global keyboard shortcut (Cmd+Shift+V)
        registerGlobalShortcut()

        // Monitor clicks outside popover to close it
        eventMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
            if self?.popover?.isShown == true {
                self?.popover?.performClose(nil)
            }
        }

        print("✅ Application launched successfully")
    }

    private func requestAccessibilityPermissions() {
        // Check if we can get the frontmost application (requires permissions)
        if NSWorkspace.shared.frontmostApplication == nil {
            print("⚠️ May need accessibility permissions")
        }

        // Test clipboard access
        let testPasteboard = NSPasteboard.general
        let _ = testPasteboard.changeCount
        print("📋 Clipboard access: OK")
    }

    // Clipso lives in the menu bar, so closing its last window must never quit it.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let monitor = eventMonitor {
            NSEvent.removeMonitor(monitor)
        }
    }

    private func registerGlobalShortcut() {
        let keyCode: UInt32 = 9 // V key
        let modifiers: UInt32 = UInt32(cmdKey | shiftKey)

        var hotKeyRef: EventHotKeyRef?
        let hotKeyID = EventHotKeyID(signature: OSType(0x4356), id: 1)

        RegisterEventHotKey(keyCode, modifiers, hotKeyID, GetApplicationEventTarget(), 0, &hotKeyRef)

        var eventHandler: EventHandlerRef?
        var eventTypes = [EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))]

        InstallEventHandler(GetApplicationEventTarget(), { (_, event, userData) -> OSStatus in
            let delegate = Unmanaged<AppDelegate>.fromOpaque(userData!).takeUnretainedValue()
            delegate.togglePopover()
            return noErr
        }, 1, &eventTypes, Unmanaged.passUnretained(self).toOpaque(), &eventHandler)
    }

    @objc func handleStatusItemClick() {
        guard let event = NSApp.currentEvent else { return }

        // Right-click, or Control-click, shows the menu
        if event.type == .rightMouseUp || event.modifierFlags.contains(.control) {
            showStatusMenu()
        } else {
            // Left-click: toggle popover
            togglePopover()
        }
    }

    @objc func togglePopover() {
        if let button = statusItem?.button {
            if popover?.isShown == true {
                popover?.performClose(nil)
            } else {
                popover?.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
                NSApp.activate(ignoringOtherApps: true)
            }
        }
    }

    private func showStatusMenu() {
        guard let button = statusItem?.button else { return }

        if popover?.isShown == true {
            popover?.performClose(nil)
        }

        // Pop the menu up directly under the icon. Assigning statusItem.menu and calling
        // performClick from inside the click handler is unreliable on recent macOS and
        // can show nothing at all.
        let menu = buildStatusMenu()
        menu.popUp(positioning: nil,
                   at: NSPoint(x: 0, y: button.bounds.height + 4),
                   in: button)
    }

    // MARK: - License Menu Setup
    private func setupMenuBarMenu() {
        // Menu is built dynamically when needed
    }

    private func buildStatusMenu() -> NSMenu {
        let menu = NSMenu()

        // Show Clipso (same as left-click)
        menu.addItem(NSMenuItem(
            title: "Show Clipso",
            action: #selector(togglePopover),
            keyEquivalent: ""
        ))

        menu.addItem(NSMenuItem.separator())

        // License status
        let licenseManager = LicenseManager.shared
        if licenseManager.isProUser {
            let licenseItem = NSMenuItem(
                title: "Pro License Active",
                action: nil,
                keyEquivalent: ""
            )
            licenseItem.isEnabled = false
            menu.addItem(licenseItem)
        } else {
            menu.addItem(NSMenuItem(
                title: "Upgrade to Pro...",
                action: #selector(showUpgrade),
                keyEquivalent: "u"
            ))

            menu.addItem(NSMenuItem(
                title: "Activate License...",
                action: #selector(showLicenseActivation),
                keyEquivalent: "l"
            ))
        }

        menu.addItem(NSMenuItem.separator())

        // Settings
        menu.addItem(NSMenuItem(
            title: "Settings...",
            action: #selector(showSettings),
            keyEquivalent: ","
        ))

        menu.addItem(NSMenuItem.separator())

        // Quit
        menu.addItem(NSMenuItem(
            title: "Quit Clipso",
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q"
        ))

        // Point the item actions at this delegate directly, so they work whether or not
        // a Clipso window is key when the menu pops up
        for item in menu.items where item.action != nil && item.action != #selector(NSApplication.terminate(_:)) {
            item.target = self
        }

        return menu
    }

    @objc private func showUpgrade() {
        if let existingWindow = upgradeWindow {
            existingWindow.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 450, height: 420),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.center()
        window.title = "Upgrade to Pro"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentViewController = NSHostingController(
            rootView: ProUpgradePromptView(feature: "Pro Features", onClose: { [weak window] in
                window?.close()
            })
        )
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        upgradeWindow = window
    }

    @objc private func showLicenseActivation() {
        // If window already exists, bring it to front
        if let existingWindow = licenseWindow {
            existingWindow.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }

        // Create new window and retain it
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 500, height: 400),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.center()
        window.title = "Activate License"
        // AppDelegate holds the only reference. Without this, AppKit also releases the
        // window when it closes, the window is freed twice and Clipso crashes.
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentViewController = NSHostingController(
            rootView: LicenseActivationView(onClose: { [weak window] in
                window?.close()
            })
        )
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        // Retain window to prevent deallocation
        licenseWindow = window
    }

    @objc private func showSettings() {
        // Try the modern macOS 13+ selector first (with safety check)
        let modernSelector = Selector(("showSettingsWindow:"))
        if NSApp.responds(to: modernSelector) {
            if NSApp.sendAction(modernSelector, to: nil, from: nil) {
                return
            }
        }

        // Fall back to the older selector for macOS 12 and earlier (with safety check)
        let legacySelector = Selector(("showPreferencesWindow:"))
        if NSApp.responds(to: legacySelector) {
            if NSApp.sendAction(legacySelector, to: nil, from: nil) {
                return
            }
        }

        // If custom window already exists, bring it to front
        if let existingWindow = settingsWindow {
            existingWindow.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }

        // If neither selector worked, open a custom settings window
        print("⚠️ Native settings selectors not available, using custom window")
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 600, height: 600),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.center()
        window.title = "Settings"
        // See showLicenseActivation: AppDelegate owns the window, AppKit must not release it.
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentViewController = NSHostingController(
            rootView: SettingsView()
                .environment(\.managedObjectContext, PersistenceController.shared.container.viewContext)
        )
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        // Retain window to prevent deallocation
        settingsWindow = window
    }

    // MARK: - NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        // Clean up window references when windows are closed
        if let window = notification.object as? NSWindow {
            if window == settingsWindow {
                settingsWindow = nil
            } else if window == licenseWindow {
                licenseWindow = nil
            } else if window == upgradeWindow {
                upgradeWindow = nil
            }
        }
    }
}
