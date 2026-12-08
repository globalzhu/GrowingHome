import SwiftUI
import AVKit
import Combine

private struct WatchTicket: Decodable { let ticket: String }
private struct PatCount: Decodable { let count: Int }

struct RoomGrowth: View {
    let pet: Resident
    let player: AVPlayer?
    let covered: Bool
    @Binding var count: Int?
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var lowMotion
    @State private var playback = false
    @State private var sending = false
    @State private var pulse = 0
    @State private var heart = false
    @State private var visitDone = false

    private var eligible: Bool {
        playback && !covered && !park.offline && phase == .active && park.profile != nil
    }

    var body: some View {
        HStack(spacing: 16) {
            Button(action: pat) {
                Label(GrowthText.name("pat"), systemImage: "hand.raised.fill")
                    .frame(minHeight: 36)
            }
            .disabled(sending || park.offline || park.profile == nil)
            .buttonStyle(.bordered)
            .overlay(alignment: .topTrailing) {
                Image(systemName: "heart.fill").foregroundStyle(.pink)
                    .offset(y: heart && !lowMotion ? -24 : 0).opacity(heart ? 1 : 0)
                    .accessibilityHidden(true).allowsHitTesting(false)
            }
            VStack(alignment: .leading, spacing: 4) {
                if let count {
                    Text(GrowthText.format("pats", count)).font(.subheadline)
                        .contentTransition(.numericText())
                }
                if visitDone {
                    Label(GrowthText.name("visitDone"), systemImage: "checkmark.circle.fill")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .task(id: "\(pet.id)/\(park.offline)/\(park.growth?.day ?? "")") {
            guard !park.offline else { return }
            visitDone = false
            let before = count
            if let r: PatCount = try? await park.client.request(.patTotal, id: pet.id, authenticated: false),
               !Task.isCancelled, before == count { count = r.count }
        }
        .task(id: player.map(ObjectIdentifier.init)) {
            playback = false
            guard let player else { return }
            for await status in player.publisher(for: \.timeControlStatus).values {
                if Task.isCancelled { return }
                playback = status == .playing
            }
        }
        .task(id: "\(eligible)/\(park.profile?.id ?? "")/\(pet.id)") {
            guard eligible, let user = park.profile?.id else { return }
            while !Task.isCancelled && eligible && park.profile?.id == user {
                do {
                    try await GrowthClock.visit {
                        let issued: WatchTicket = try await park.client.request(.visitStart, id: pet.id, body: payload())
                        return issued.ticket
                    } finish: { ticket in
                        guard eligible, park.profile?.id == user, player?.timeControlStatus == .playing else {
                            throw CancellationError()
                        }
                        let _: Empty = try await park.client.request(.visitFinish, id: pet.id, body: payload(["ticket":ticket]))
                        if !Task.isCancelled { visitDone = true; park.scheduleGrowth() }
                    }
                } catch { return }
            }
        }
        .task(id: pulse) {
            guard pulse > 0 else { return }
            withAnimation(lowMotion ? nil : .easeOut(duration: 0.2)) { heart = true }
            try? await Task.sleep(for: .milliseconds(450))
            guard !Task.isCancelled else { return }
            withAnimation(lowMotion ? nil : .easeIn(duration: 0.15)) { heart = false }
        }
    }

    private func pat() {
        guard !sending else { return }
        sending = true
        Task {
            defer { sending = false }
            await park.action {
                let r: PatCount = try await park.client.request(.pat, id: pet.id, body: payload(), key: UUID().uuidString)
                count = max(count ?? 0, r.count)
                pulse += 1
                park.scheduleGrowth()
            }
        }
    }
}
