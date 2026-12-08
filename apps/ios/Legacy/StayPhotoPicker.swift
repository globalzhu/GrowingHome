import SwiftUI
import PhotosUI

struct StayPhotoPicker: View {
    let owner: String
    @Binding var bytes: Data?
    @Environment(Park.self) private var park
    @State private var selected: PhotosPickerItem?
    @State private var loading = false
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let bytes, let image = StayPhoto.preview(bytes) {
                Image(decorative: image, scale: 1).resizable().scaledToFit()
                    .frame(maxHeight: 220).privacySensitive()
            }
            PhotosPicker(selection: $selected, matching: .images, photoLibrary: .shared()) {
                Label(stayText(bytes == nil ? "choosePhoto" : "replacePhoto"), systemImage: "photo")
            }.buttonStyle(.borderless).disabled(loading)
            if loading { ProgressView() }
            if failed { Text(stayText("INVALID_PHOTO")).foregroundStyle(.red) }
            if bytes != nil {
                Button(stayText("removePhoto"), role: .destructive) {
                    selected = nil
                    bytes = nil
                    failed = false
                }.buttonStyle(.borderless)
            }
            Text(stayText("photoPrivacy")).font(.footnote).foregroundStyle(.secondary)
        }
        .task(id: selected) {
            guard let item = selected else { return }
            loading = true
            bytes = nil
            failed = false
            defer { if selected == item { loading = false; selected = nil } }
            do {
                guard let data = try await item.loadTransferable(type: Data.self) else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                try Task.checkCancellation()
                let encoded = try await Task.detached(priority: .userInitiated) {
                    try StayPhoto.prepare(data)
                }.value
                guard !Task.isCancelled, selected == item, park.profile?.id == owner else { return }
                bytes = encoded
            } catch {
                if !Task.isCancelled && selected == item && park.profile?.id == owner { failed = true }
            }
        }
    }
}
