import Foundation
import ImageIO
import UniformTypeIdentifiers

enum StayPhoto {
    // Only pixels from the selected image are re-encoded. In particular, do
    // not copy the source EXIF, GPS, embedded thumbnail or file name.
    static func prepare(_ original: Data) throws -> Data {
        guard !original.isEmpty, original.count <= 32_000_000,
              let source = CGImageSourceCreateWithData(original as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 1024
              ] as CFDictionary) else { throw CocoaError(.fileReadCorruptFile) }
        let bytes = NSMutableData()
        guard let jpeg = CGImageDestinationCreateWithData(bytes, UTType.jpeg.identifier as CFString, 1, nil)
        else { throw CocoaError(.fileWriteUnknown) }
        CGImageDestinationAddImage(jpeg, image, [kCGImageDestinationLossyCompressionQuality: 0.78] as CFDictionary)
        guard CGImageDestinationFinalize(jpeg), bytes.length <= 2_100_000 else {
            throw CocoaError(.fileWriteUnknown)
        }
        return bytes as Data
    }

    static func preview(_ data: Data) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 720
        ] as CFDictionary)
    }
}
