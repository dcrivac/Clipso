import Foundation
import CoreData
import SQLite3

// MARK: - Core Data Persistence
class PersistenceController {
    static let shared = PersistenceController()

    static let preview: PersistenceController = {
        let controller = PersistenceController(inMemory: true)
        let context = controller.container.viewContext

        // Create sample data for previews
        for i in 0..<5 {
            let item = ClipboardItemEntity(context: context)
            item.id = UUID()
            item.timestamp = Date().addingTimeInterval(TimeInterval(-i * 3600))
            item.content = "Sample text \(i)"
            item.category = Int16(ClipboardCategory.text.rawValue)
            item.type = 0
            item.isEncrypted = false
        }

        do {
            try context.save()
        } catch {
            print("Failed to save preview context: \(error)")
        }

        return controller
    }()

    let container: NSPersistentContainer

    init(inMemory: Bool = false) {
        // Use the .xcdatamodeld file
        container = NSPersistentContainer(name: "ClipboardManager")

        if inMemory {
            container.persistentStoreDescriptions.first?.url = URL(fileURLWithPath: "/dev/null")
        }

        // Overwrite deleted clipboard data instead of leaving it in the file's free space
        container.persistentStoreDescriptions.first?.setValue("ON" as NSString, forPragmaNamed: "secure_delete")

        container.loadPersistentStores { description, error in
            if let error = error {
                fatalError("Unable to load persistent stores: \(error)")
            }
        }

        container.viewContext.automaticallyMergesChangesFromParent = true
    }

    /// Empties SQLite's write-ahead log, which otherwise keeps old copies of changed rows.
    @discardableResult
    func truncateWriteAheadLog() -> Bool {
        guard let url = container.persistentStoreCoordinator.persistentStores.first?.url else { return false }

        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK else { return false }
        sqlite3_busy_timeout(db, 1000)

        var statement: OpaquePointer?
        defer { sqlite3_finalize(statement) }
        guard sqlite3_prepare_v2(db, "PRAGMA wal_checkpoint(TRUNCATE)", -1, &statement, nil) == SQLITE_OK,
              sqlite3_step(statement) == SQLITE_ROW else { return false }
        return sqlite3_column_int(statement, 0) == 0   // 1 means another connection blocked it
    }

    func save() {
        let context = container.viewContext
        debugLog("💾 save() called. hasChanges: \(context.hasChanges)")

        if context.hasChanges {
            do {
                try context.save()
                debugLog("✅ Context saved successfully!")
            } catch {
                debugLog("❌ Save ERROR: \(error)")
            }
        } else {
            debugLog("⚠️ No changes to save")
        }
    }
}
