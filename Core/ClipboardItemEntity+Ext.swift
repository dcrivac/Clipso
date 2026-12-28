import Foundation
import AppKit
import CoreData

// MARK: - Core Data Entity Extension
extension ClipboardItemEntity {
    var clipboardCategory: ClipboardCategory {
        get { ClipboardCategory(rawValue: Int(category)) ?? .text }
        set { category = Int16(newValue.rawValue) }
    }

    var displayContent: String {
        if isEncrypted, let encData = encryptedContent {
            return EncryptionHelper.decrypt(encData) ?? "[Encrypted]"
        }
        return content ?? ""
    }

    var displayImage: NSImage? {
        guard let data = imageData else { return nil }
        if isEncrypted && !hasUnencryptedImage {
            return EncryptionHelper.decryptImage(data).flatMap { NSImage(data: $0) }
        }
        return NSImage(data: data)
    }

    var displayOCRText: String? {
        guard let text = ocrText, text.hasPrefix(Self.encryptedOCRPrefix) else { return ocrText }
        return Data(base64Encoded: String(text.dropFirst(Self.encryptedOCRPrefix.count)))
            .flatMap { EncryptionHelper.decrypt($0) }
    }

    /// Stores OCR text, encrypted if the item is. Returns false (storing nothing) if that fails.
    @discardableResult
    func setOCRText(_ text: String) -> Bool {
        guard isEncrypted else {
            ocrText = text
            return true
        }
        guard let encrypted = EncryptionHelper.encrypt(text) else { return false }
        ocrText = Self.encryptedOCRPrefix + encrypted.base64EncodedString()
        return true
    }

    /// Encrypts image data and OCR text that earlier versions left readable on encrypted items.
    func encryptLegacyImage() -> Bool {
        guard isEncrypted else { return true }
        if hasUnencryptedImage, let data = imageData {
            guard let encrypted = EncryptionHelper.encryptRepeatably(data) else { return false }
            imageData = encrypted
        }
        if let text = ocrText, !text.hasPrefix(Self.encryptedOCRPrefix) {
            return setOCRText(text)
        }
        return true
    }

    /// Re-encrypts text from earlier versions, which gave different bytes each time, so that
    /// duplicates match. Leaves text it can't decrypt alone.
    func makeEncryptedTextRepeatable() -> Bool {
        guard EncryptionHelper.isKeyAvailable else { return false }
        guard isEncrypted, let data = encryptedContent, let text = EncryptionHelper.decrypt(data) else { return true }
        guard let encrypted = EncryptionHelper.encryptRepeatably(Data(text.utf8)) else { return false }
        if encrypted != data { encryptedContent = encrypted }
        return true
    }

    private static let encryptedOCRPrefix = "enc:v1:"

    // Images are always captured as PNG, so the signature tells plain data from encrypted
    private var hasUnencryptedImage: Bool {
        imageData?.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) ?? false
    }
}
