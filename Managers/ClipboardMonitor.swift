import SwiftUI
import AppKit
import CoreData
import UniformTypeIdentifiers

// MARK: - Clipboard Monitor (Enhanced with OCR)
class ClipboardMonitor: ObservableObject {
    private var timer: Timer?
    private var lastChangeCount: Int = 0
    private let pasteboard = NSPasteboard.general
    private let context: NSManagedObjectContext
    private let settings = SettingsManager.shared

    init(context: NSManagedObjectContext) {
        self.context = context
    }

    func startMonitoring() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }

            self.lastChangeCount = self.pasteboard.changeCount
            NSLog("📋 Clipboard monitoring started. Initial change count: \(self.lastChangeCount)")

            // Earlier builds wrote copied text to this world-readable file; remove any leftover copy
            try? FileManager.default.removeItem(atPath: "/tmp/clipboard_monitor_debug.txt")

            // Create timer on main thread
            self.timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
                self?.checkClipboard()
            }

            // Ensure timer runs in common modes
            if let timer = self.timer {
                RunLoop.main.add(timer, forMode: .common)
            }

            NSLog("✅ Timer created and scheduled")
            self.cleanupOldItems()
            self.encryptExistingImages()
            self.convertExistingEncryptedText()
        }
    }

    func stopMonitoring() {
        timer?.invalidate()
        timer = nil
    }

    private func checkClipboard() {
        let currentChangeCount = pasteboard.changeCount

        if currentChangeCount != lastChangeCount {
            NSLog("📋 Clipboard changed! Count: \(lastChangeCount) → \(currentChangeCount)")
            lastChangeCount = currentChangeCount

            if let frontmostApp = NSWorkspace.shared.frontmostApplication?.localizedName {
                NSLog("📱 Current app: \(frontmostApp)")
                if settings.excludedApps.contains(frontmostApp) {
                    NSLog("⏭️ Skipping - app is excluded")
                    return
                }
            }

            captureClipboardContent()
        }
    }

    private func captureClipboardContent() {
        let types = pasteboard.types ?? []
        NSLog("📋 Available pasteboard types: \(types)")

        var content = ""
        var itemType: Int16 = 0
        var category: Int16 = 0
        var imageData: Data?
        var image: NSImage?

        if types.contains(.string), let text = pasteboard.string(forType: .string) {
            content = text
            itemType = 0
            category = Int16(categorizeText(text).rawValue)
            NSLog("✅ Captured text (\(content.count) characters)")
        } else if types.contains(.png) || types.contains(.tiff),
                let img = NSImage(pasteboard: pasteboard),
                let tiffData = img.tiffRepresentation,
                let bitmapImage = NSBitmapImageRep(data: tiffData),
                let pngData = bitmapImage.representation(using: .png, properties: [:]) {
            content = "Image"
            itemType = 1
            category = Int16(ClipboardCategory.image.rawValue)
            imageData = pngData
            image = img
            NSLog("✅ Captured image")
        } else if types.contains(.URL), let url = pasteboard.string(forType: .URL) {
            content = url
            itemType = 2
            category = Int16(ClipboardCategory.link.rawValue)
            NSLog("✅ Captured URL")
        } else {
            NSLog("⚠️ No supported content type found")
        }

        // The same data encrypts to the same bytes, so these also find encrypted duplicates
        var storedImageData = imageData
        var encryptedContent: Data?
        if settings.enableEncryption, !content.isEmpty {
            encryptedContent = EncryptionHelper.encryptRepeatably(Data(content.utf8))
            if let plainData = imageData {
                storedImageData = EncryptionHelper.encryptRepeatably(plainData)
            }
            guard encryptedContent != nil, (storedImageData == nil) == (imageData == nil) else {
                NSLog("❌ Item not saved: encryption failed")
                return
            }
        }

        if !content.isEmpty {
            NSLog("Content not empty, checking for duplicates...")

            let fetchRequest: NSFetchRequest<ClipboardItemEntity> = ClipboardItemEntity.fetchRequest()
            // Images all share the placeholder content "Image", so compare their data instead
            if let imageData = imageData, let storedImageData = storedImageData {
                fetchRequest.predicate = NSPredicate(
                    format: "type == %d AND ((isEncrypted == NO AND imageData == %@) OR (isEncrypted == YES AND imageData == %@))",
                    itemType, imageData as NSData, storedImageData as NSData)
            } else if let encryptedContent = encryptedContent {
                fetchRequest.predicate = NSPredicate(
                    format: "type != 1 AND (content == %@ OR (isEncrypted == YES AND encryptedContent == %@))",
                    content, encryptedContent as NSData)
            } else {
                fetchRequest.predicate = NSPredicate(format: "type != 1 AND content == %@", content)
            }
            fetchRequest.fetchLimit = 1

            do {
                let existingItems = try context.fetch(fetchRequest)
                if existingItems.isEmpty {
                    NSLog("💾 Saving new clipboard item...")

                    let item = ClipboardItemEntity(context: context)
                    item.id = UUID()
                    item.timestamp = Date()
                    item.type = itemType
                    item.category = category
                    item.imageData = storedImageData
                    item.isFavorite = false
                    item.accessCount = 0
                    item.contextScore = 0.5

                    if let encryptedContent = encryptedContent {
                        item.encryptedContent = encryptedContent
                        item.isEncrypted = true
                    } else {
                        item.content = content
                        item.isEncrypted = false
                    }

                    if let frontmostApp = NSWorkspace.shared.frontmostApplication?.localizedName {
                        item.sourceApp = frontmostApp
                    }

                    // OCR for images
                    if settings.enableOCR, let img = image {
                        OCREngine.shared.extractText(from: img) { [weak self] extractedText in
                            DispatchQueue.main.async {
                                if let text = extractedText {
                                    item.setOCRText(text)
                                    self?.context.perform {
                                        PersistenceController.shared.save()
                                    }
                                }
                            }
                        }
                    }

                    debugLog("💾 Calling save()...")
                    PersistenceController.shared.save()
                    debugLog("✅ After save() call")

                    // Process embeddings in background if semantic search enabled (Pro only;
                    // free users can't use the results, so skip the work)
                    if settings.enableSemanticSearch && LicenseManager.shared.canUseSemanticSearch() {
                        EmbeddingProcessor.shared.processNewItem(item, context: context)
                    }

                    enforceItemLimit()
                    NSLog("✅ Clipboard item saved successfully")
                } else {
                    NSLog("⏭️ Duplicate content - skipping")
                }
            } catch {
                NSLog("❌ Failed to check duplicates: \(error.localizedDescription)")
            }
        } else {
            NSLog("⚠️ Content is empty, not saving")
        }
    }

    private func categorizeText(_ text: String) -> ClipboardCategory {
        if text.range(of: #"^https?://[^\s]+"#, options: .regularExpression) != nil {
            return .link
        } else if text.range(of: #"^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$"#, options: [.regularExpression, .caseInsensitive]) != nil {
            return .email
        } else if text.range(of: #"^\+?[\d\s\-\(\)]{10,}$"#, options: .regularExpression) != nil {
            return .phone
        } else if text.range(of: #"^#([A-Fa-f0-9]{6}|[A-Fa-f0-9]{3})$"#, options: .regularExpression) != nil {
            return .color
        }

        let codePatterns = ["func ", "function ", "const ", "let ", "var ", "class ", "def ", "import "]
        if codePatterns.contains(where: { text.contains($0) }) {
            return .code
        }

        return .text
    }

    private func enforceItemLimit() {
        let fetchRequest: NSFetchRequest<ClipboardItemEntity> = ClipboardItemEntity.fetchRequest()
        fetchRequest.sortDescriptors = [NSSortDescriptor(keyPath: \ClipboardItemEntity.timestamp, ascending: false)]
        // Fetch only the items over the limit; loading every stored image here is slow
        fetchRequest.fetchOffset = settings.effectiveMaxItems
        fetchRequest.includesPropertyValues = false

        do {
            let itemsToDelete = try context.fetch(fetchRequest)
            for item in itemsToDelete {
                context.delete(item)
            }
            if !itemsToDelete.isEmpty {
                PersistenceController.shared.save()
            }
        } catch {
            print("Failed to enforce limit: \(error)")
        }
    }

    /// Earlier versions left the image and its OCR text readable on items marked as encrypted.
    /// Converts them once, one per run loop pass so a large history doesn't block the UI.
    private func encryptExistingImages() {
        let doneKey = "didEncryptExistingImages"
        guard !UserDefaults.standard.bool(forKey: doneKey) else { return }

        let fetchRequest = NSFetchRequest<NSManagedObjectID>(entityName: "ClipboardItemEntity")
        fetchRequest.resultType = .managedObjectIDResultType
        fetchRequest.predicate = NSPredicate(format: "type == 1 AND isEncrypted == YES")

        do {
            convertItems(try context.fetch(fetchRequest)[...], using: { $0.encryptLegacyImage() }) {
                guard PersistenceController.shared.truncateWriteAheadLog() else {
                    NSLog("⚠️ Old image data not cleared from the database log; will retry at next launch")
                    return
                }
                UserDefaults.standard.set(true, forKey: doneKey)
            }
        } catch {
            NSLog("❌ Failed to find images to encrypt: \(error.localizedDescription)")
        }
    }

    /// Lets duplicate checks match encrypted text saved by earlier versions. Runs once.
    private func convertExistingEncryptedText() {
        let doneKey = "didConvertEncryptedText"
        guard !UserDefaults.standard.bool(forKey: doneKey) else { return }

        let fetchRequest = NSFetchRequest<NSManagedObjectID>(entityName: "ClipboardItemEntity")
        fetchRequest.resultType = .managedObjectIDResultType
        fetchRequest.predicate = NSPredicate(format: "type != 1 AND isEncrypted == YES")

        do {
            convertItems(try context.fetch(fetchRequest)[...], using: { $0.makeEncryptedTextRepeatable() }) {
                UserDefaults.standard.set(true, forKey: doneKey)
            }
        } catch {
            NSLog("❌ Failed to find encrypted text to convert: \(error.localizedDescription)")
        }
    }

    /// Converts and saves one item per run loop pass. Stops without calling `completion` on failure.
    private func convertItems(_ ids: ArraySlice<NSManagedObjectID>, using convert: @escaping (ClipboardItemEntity) -> Bool,
                              completion: @escaping () -> Void) {
        guard let id = ids.first else {
            completion()
            return
        }

        // The item may have been deleted since the fetch
        if let item = try? context.existingObject(with: id) as? ClipboardItemEntity {
            guard convert(item) else {
                context.refresh(item, mergeChanges: false)
                NSLog("❌ Existing items not converted; will retry at next launch")
                return
            }
            do {
                if context.hasChanges { try context.save() }
            } catch {
                context.refresh(item, mergeChanges: false)
                NSLog("❌ Failed to save converted item: \(error.localizedDescription)")
                return
            }
        }

        DispatchQueue.main.async { [weak self] in
            self?.convertItems(ids.dropFirst(), using: convert, completion: completion)
        }
    }

    private func cleanupOldItems() {
        let retentionDays = settings.effectiveRetentionDays
        guard let cutoffDate = Calendar.current.date(byAdding: .day, value: -retentionDays, to: Date()) else {
            print("⚠️ Failed to calculate cutoff date for cleanup")
            return
        }
        let fetchRequest: NSFetchRequest<ClipboardItemEntity> = ClipboardItemEntity.fetchRequest()
        fetchRequest.predicate = NSPredicate(format: "timestamp < %@", cutoffDate as NSDate)

        do {
            let oldItems = try context.fetch(fetchRequest)
            for item in oldItems {
                context.delete(item)
            }
            if !oldItems.isEmpty {
                PersistenceController.shared.save()
            }
        } catch {
            print("Failed to cleanup: \(error)")
        }
    }
}
