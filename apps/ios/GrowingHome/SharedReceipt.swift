import SwiftUI
import AVKit

private func receiptLabel(_ key: String) -> String {
    NSLocalizedString(key, tableName: "PlannedMeals", comment: "")
}

// This route also works on a cold launch, before guest creation, during onboarding,
// and for a resident no longer listed in the live park.
struct GrowingHomeRoot: View {
    @Environment(Park.self) private var park

    var body: some View {
        if let route = park.sharedReceipt {
            SharedReceiptScreen(route: route).id(route.id)
        } else {
            Tabs()
        }
    }
}

struct ReceiptCaption: View {
    let receipt: Receipt
    var source: String? = nil
    @Environment(Park.self) private var park

    var body: some View {
        VStack(spacing: 8) {
            if let n = receipt.participants, n > 0 {
                Label(String(format: receiptLabel("count"), n), systemImage: "person.2")
                    .font(.subheadline.weight(.medium))
            }
            if receipt.isGroupObservation, let stamp = receipt.aquatic?.observed_ms {
                Label(aquaticText("proof"), systemImage: "fish").font(.headline)
                Text(Date(timeIntervalSince1970: Double(stamp)/1000), format: .dateTime.year().month().day().hour().minute())
                Text(aquaticText("groupOnly")).font(.callout)
                if receipt.aquatic?.simulation == true { Text(aquaticText("demo")).foregroundStyle(.secondary) }
            } else if receipt.kind == "snapshot" && receipt.media["image"]?.lastPathComponent.hasPrefix("poster-") != false {
                Label(receiptLabel("illustration"), systemImage: "photo")
                    .font(.callout).foregroundStyle(.secondary)
            } else {
                Text(receiptLabel(source ?? (park.simulated ? "archive" : "unverified")))
                    .font(.callout).foregroundStyle(.secondary)
            }
        }.multilineTextAlignment(.center)
    }
}

private struct SharedReceiptScreen: View {
    let route: SharedReceiptLink
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var receipt: Receipt?
    @State private var player: AVPlayer?
    @State private var problem: String?
    @State private var attempt = 0

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    if phase != .active {
                        Image(systemName: "lock").accessibilityHidden(true)
                    } else if let problem {
                        ContentUnavailableView {
                            Label(receiptLabel(problem), systemImage: "photo.badge.exclamationmark")
                        } actions: {
                            if problem != "expiredLink" { retry }
                        }
                    } else if let receipt {
                        ReceiptCaption(receipt: receipt)
                        if let player {
                            VideoPlayer(player: player)
                                .aspectRatio(16/9, contentMode: .fit)
                                .onReceive(player.publisher(for: \.status)) { status in
                                    if status == .failed { problem = "failedLink"; player.pause() }
                                }
                        } else if let image = receipt.media["image"] {
                            AsyncImage(url: image) { state in
                                switch state {
                                case .success(let picture):
                                    picture.resizable().scaledToFit().accessibilityLabel(receiptLabel("sharedTitle"))
                                case .failure: retry
                                default: ProgressView()
                                }
                            }
                        }
                        Text(receiptLabel("readOnly")).font(.footnote).foregroundStyle(.secondary)
                    } else { ProgressView() }
                }
                .frame(maxWidth: .infinity).padding()
            }
            .navigationTitle(receiptLabel("sharedTitle"))
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(receiptLabel("closeLink")) { clear(); park.sharedReceipt = nil }
                }
            }
        }
        .task(id: "\(attempt)/\(phase == .active)") {
            clear()
            guard phase == .active else { return }
            do {
                let fresh = try await route.resolve(client: park.client)
                guard !Task.isCancelled, park.sharedReceipt?.id == route.id, phase == .active else { return }
                if fresh.kind == "video", let url = fresh.media["landscape"] {
                    let clip = AVPlayer(url: url)
                    clip.isMuted = true
                    player = clip
                }
                receipt = fresh
            } catch {
                guard !Task.isCancelled, park.sharedReceipt?.id == route.id else { return }
                problem = (error as? APIError)?.error.code == "NOT_FOUND" ? "expiredLink" : "failedLink"
            }
        }
        .onDisappear { clear() }
    }

    private var retry: some View {
        Button("retry") { attempt += 1 }.buttonStyle(.bordered)
    }

    private func clear() {
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        receipt = nil
        problem = nil
    }
}
