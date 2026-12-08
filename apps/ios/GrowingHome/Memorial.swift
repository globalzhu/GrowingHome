import SwiftUI

private func memoryText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "Memorial", comment: "")
}

private struct MemorialRecord: Decodable {
    let name, reason, tribute: String
    let departed_ms, arrival_ms: Double?
    let photo: URL
    let diary_days: Int
    let simulation: Bool
}

struct ResidentMemorial: View {
    let petID: String
    @Environment(Park.self) private var park
    @State private var record: MemorialRecord?
    @State private var failed = false
    @State private var attempt = 0

    private func date(_ ms: Double) -> String {
        let format = Date.FormatStyle(date: .long, time: .omitted, timeZone: .gmt)
        return Date(timeIntervalSince1970: ms / 1000).formatted(format)
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label(memoryText("heading"), systemImage: "leaf").font(.headline)
            if let r = record {
                AsyncImage(url: r.photo) { image in
                    image.resizable().scaledToFit()
                } placeholder: {
                    Image(systemName: "leaf").font(.largeTitle).frame(maxWidth: .infinity, minHeight: 120)
                }.clipShape(.rect(cornerRadius: 18)).accessibilityLabel(r.name)
                Text(r.name).font(.largeTitle.bold())
                Text(memoryText("reason." + r.reason)).font(.title3.weight(.medium))
                if let arrival = r.arrival_ms { LabeledContent(memoryText("arrival"), value: date(arrival)) }
                if let departed = r.departed_ms { LabeledContent(memoryText("departure"), value: date(departed)) }
                if !r.tribute.isEmpty { Text(verbatim: r.tribute).fixedSize(horizontal: false, vertical: true) }
                Text(String(format: memoryText("diaries"), r.diary_days)).font(.callout)
                if r.simulation { Text(memoryText("simulation")).font(.caption).foregroundStyle(.secondary) }
            } else if failed || park.offline {
                Text(memoryText("unavailable"))
                Button("retry") { attempt += 1 }.disabled(park.offline)
            } else { ProgressView() }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: "\(petID)-\(attempt)-\(park.offline)") {
            guard !park.offline else { return }
            failed = false
            do {
                let fresh: MemorialRecord = try await park.client.request(.memorial, id: petID, authenticated: false)
                if !Task.isCancelled { record = fresh }
            } catch { if !Task.isCancelled { failed = true } }
        }
    }
}
