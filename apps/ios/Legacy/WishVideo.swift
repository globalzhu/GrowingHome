import SwiftUI
import AVKit
import Combine

private func wishText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "WishVideo", comment: "")
}

private func orderText(_ key: String) -> String {
    NSLocalizedString(key, tableName: "MessageCenter", comment: "")
}

// Both the store and the inbox resolve an order against the active member's current list.
struct ShopOrders: View {
    let owner: String
    var orderID: String?
    var notice: String?
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var orders: [ShopPurchase]?
    @State private var failed = false
    @State private var revision = 0
    @State private var showingVideo = false
    @State private var parcel: ShipmentStatus?
    @State private var checkout: CartOrder?
    @State private var trackingFailed = false

    private var signedIn: Bool { park.profile?.id == owner && park.profile?.guest == false }

    var body: some View {
        Group {
            if !signedIn { ContentUnavailableView("signInAgain", systemImage: "lock") }
            else if let orders {
                if let orderID {
                    if let purchase = orders.first(where: { $0.id == orderID }) {
                        detail(purchase)
                    } else if orders.contains(where:{ $0.cart_id == orderID }) {
                        package(orders.filter { $0.cart_id == orderID })
                    } else {
                        ContentUnavailableView(orderText("unavailable"), systemImage: "shippingbox")
                    }
                } else {
                    List(orders) { order in
                        NavigationLink { ShopOrders(owner: owner, orderID: order.id) } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(order.name).font(.headline)
                                HStack {
                                    Text(orderText("state." + order.state))
                                    Spacer()
                                    Text(order.price)
                                }.font(.subheadline).foregroundStyle(.secondary)
                                RefundBadge(order:order)
                                if order.playable {
                                    Label(wishText("ready"), systemImage: "play.rectangle.fill").foregroundStyle(.tint)
                                }
                            }
                        }
                    }
                    .overlay {
                        if orders.isEmpty { ContentUnavailableView(wishText("empty"), systemImage: "shippingbox") }
                    }
                    .refreshable { await reload() }
                }
            } else if failed {
                ContentUnavailableView {
                    Label(wishText("listFailed"), systemImage: "wifi.exclamationmark")
                } actions: {
                    Button("retry") { Task { await reload() } }
                }
            } else { ProgressView() }
        }
        .navigationTitle(orderID == nil ? wishText("orders") : orderText("order"))
        .task(id: phase) { if phase == .active && !showingVideo { await reload() } }
        .onChange(of: signedIn) {
            if !signedIn { revision += 1; orders = nil; showingVideo = false; parcel = nil }
        }
        .sheet(isPresented: $showingVideo, onDismiss: { Task { await reload() } }) {
            if let orderID {
                WishPlayback(owner: owner, orderID: orderID)
            }
        }
    }

    private func package(_ rows: [ShopPurchase]) -> some View {
        List {
            if let notice { Text(notice).font(.headline) }
            if let checkout,checkout.id==orderID,let state=checkout.fulfillment {
                LabeledContent(storeText("fulfillment"),value:storeText("fulfillment."+state))
            }
            Section(storeText("package")) {
                ForEach(rows) { item in
                    NavigationLink { ShopOrders(owner:owner,orderID:item.id) } label: {
                        VStack(alignment:.leading,spacing:6) {
                            LabeledContent(item.name + " × " + String(item.qty), value:item.price)
                            Text(orderText("state." + item.state)).font(.subheadline).foregroundStyle(.secondary)
                            RefundBadge(order:item)
                        }
                    }
                }
                LabeledContent(storeText("total"),value:storePrice(rows.reduce(0) { $0 + $1.amount })).bold()
                if rows.contains(where:{$0.refunded>0}) {
                    LabeledContent(storeText("returned"),value:storePrice(rows.reduce(0){$0+$1.refunded}))
                    LabeledContent(storeText("net"),value:storePrice(rows.reduce(0){$0+$1.netPaid})).bold()
                }
            }
        }.refreshable { await reload() }
    }

    private func detail(_ order: ShopPurchase) -> some View {
        Form {
            Section {
                if let notice { Text(notice).font(.headline) }
                Text(order.name).font(.title3.bold())
                if let animal = park.pets.first(where: { $0.id == order.pet }) {
                    Label(animal.name, systemImage: "pawprint")
                }
            }
            if order.kind == "wish" {
                Section(wishText("video")) {
                    if order.playable {
                        Button { showingVideo = true } label: {
                            Label(wishText("watch"), systemImage: "play.rectangle.fill")
                        }
                    } else if order.state == "contributed" {
                        Text(wishText("waiting"))
                    } else if order.state == "served" {
                        Text(wishText("withdrawn"))
                    } else { Text(wishText("notReady")) }
                }
            }
            Section(orderText("order")) {
                LabeledContent(orderText("state"), value: orderText("state." + order.state))
                LabeledContent(wishText("quantity"), value: String(order.qty))
                LabeledContent(storeText("unit"), value: storePrice(order.unit_price))
                if let reference = order.cart_id {
                    NavigationLink(storeText("package")) { ShopOrders(owner:owner,orderID:reference) }
                }
                LabeledContent(orderText("amount"), value: order.price)
                RefundBadge(order:order)
                if order.refunded > 0 {
                    LabeledContent(storeText("net"),value:storePrice(order.netPaid))
                }

                LabeledContent(orderText("number"), value: order.id).textSelection(.enabled)
            }
            if order.kind == "physical", ["paid","shipped","delivered"].contains(order.state) {
                Section(storeText("shipping")) {
                    if let parcel, parcel.id == order.id {
                        if let company = parcel.carrier { LabeledContent(storeText("carrier"),value:company) }
                        if let tracking = parcel.tracking {
                            LabeledContent(orderText("tracking"),value:tracking).textSelection(.enabled)
                        }
                        if let time = parcel.shipped_ms {
                            LabeledContent(storeText("shippedAt"),value:Date(timeIntervalSince1970:Double(time)/1000).formatted())
                        }
                        if let time = parcel.delivered_ms {
                            LabeledContent(storeText("arrivedAt"),value:Date(timeIntervalSince1970:Double(time)/1000).formatted())
                        }
                        if parcel.state == "paid" { Text(storeText("notShipped")) }
                        else if parcel.tracking == nil && parcel.shipped_ms == nil { Text(orderText("state." + parcel.state)) }
                    } else if trackingFailed {
                        Text(storeText("trackingFailed"))
                        Button("retry"){Task { await reload() }}
                    } else { ProgressView() }
                }
            }
            if order.kind == "physical" {
                Section(storeText("service")) {
                    if let tid=order.ticket_id {
                        NavigationLink(storeText("followCase")) { TicketThread(owner:owner,ticketID:tid) }
                    }
                    RetailHelp(owner:owner,retailID:order.id,name:order.name)
                }
            }
            if order.state == "pending" {
                NavigationLink(storeText("reserved")) { MarketView(owner:owner).id(owner) }
            }
            Text(orderText("sandbox")).font(.footnote).foregroundStyle(.secondary)
        }
        .refreshable { await reload() }
    }

    private func reload() async {
        revision += 1
        let request = revision
        guard signedIn else { orders = nil; return }
        failed = false
        do {
            let result: Items<ShopPurchase> = try await park.client.request(.retailOrders,owner:owner)
            guard await park.client.userID == owner, signedIn, request == revision, !Task.isCancelled else { return }
            orders = result.items
            parcel = nil
            checkout = nil
            trackingFailed = false
            if let orderID,result.items.contains(where:{$0.cart_id==orderID}) {
                let cart:CartOrder?=try? await park.client.request(.cartOrder,id:orderID,owner:owner)
                guard signedIn, request==revision, !Task.isCancelled else { return }
                if let cart,cart.items.allSatisfy({line in result.items.contains{
                    $0.id==line.id && $0.state==line.state && $0.refunded==line.refunded_minor
                }}) { checkout=cart }
            }
            if let orderID, result.items.contains(where:{ $0.id == orderID && $0.kind == "physical" && ["paid","shipped","delivered"].contains($0.state) }) {
                let tracking: ShipmentStatus? = try? await park.client.request(.shipment,id:orderID,owner:owner)
                guard signedIn, request == revision, !Task.isCancelled else { return }
                parcel = tracking
                trackingFailed = tracking?.id != orderID
            }
        } catch {
            guard request == revision, !Task.isCancelled else { return }
            orders = nil
            failed = true
            if (error as? APIError)?.error.code == "SESSION_EXPIRED" { await park.load() }
        }
    }
}

private struct RefundBadge:View {
    let order:ShopPurchase
    var body:some View {
        if let value=order.refundLabel {
            Label(value,systemImage:"arrow.uturn.backward.circle").font(.subheadline)
        }
        if let pending=order.pending_refund_minor {
            Label(String(format:storeText("inReview"),storePrice(pending)),systemImage:"clock").font(.footnote)
        }
    }
}

private struct UnboxingGrant: Decodable {
    let video_url: URL
    let expires_ms: Double
}

private struct WishPlayback: View {
    let owner, orderID: String
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @Environment(\.dismiss) private var dismiss
    @State private var player: AVPlayer?
    @State private var failure: String?
    @State private var retry = 0
    @State private var expiry: Date?

    private var active: Bool {
        phase == .active && park.profile?.id == owner && park.profile?.guest == false && !park.offline
    }

    var body: some View {
        NavigationStack {
            Group {
                if !active {
                    ContentUnavailableView(wishText("inactive"), systemImage: "pause.circle")
                } else if let player, let item = player.currentItem {
                    VideoPlayer(player: player)
                        .aspectRatio(16 / 9, contentMode: .fit)
                        .onReceive(item.publisher(for: \.status).receive(on: DispatchQueue.main)) { status in
                            if status == .failed && self.player === player { stop("videoFailed") }
                        }
                        .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.failedToPlayToEndTimeNotification, object: item)) { _ in
                            if self.player === player { stop("videoFailed") }
                        }
                } else if let failure {
                    ContentUnavailableView {
                        Label(wishText(failure), systemImage: "video.slash")
                    } actions: {
                        Button("retry") { retry += 1 }
                    }
                } else { ProgressView() }
            }
            .navigationTitle(wishText("video"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(wishText("close")) { stop(); dismiss() }
                }
            }
        }
        .task(id: active ? retry : -1) {
            stop()
            guard active else { return }
            await play()
        }
        .task(id: expiry) {
            guard let expiry else { return }
            do { try await Task.sleep(for: .seconds(max(0, expiry.timeIntervalSinceNow))) }
            catch { return }
            if self.expiry == expiry { stop("expired") }
        }
        .onDisappear { stop() }
    }

    private func stop(_ reason: String? = nil) {
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        expiry = nil
        failure = reason
    }

    private func play() async {
        do {
            let grant: UnboxingGrant = try await park.client.request(.wishVideo, id: orderID)
            guard await park.client.userID == owner, active, !Task.isCancelled else { return }
            let end = Date(timeIntervalSince1970: grant.expires_ms / 1000)
            guard end > Date() else { stop("expired"); return }
            let clip = AVPlayer(url: grant.video_url)
            clip.allowsExternalPlayback = false
            clip.isMuted = true
            player = clip
            expiry = end
            clip.play()

            // A downloaded buffer can outlive a withdrawal. Revalidate this same
            // short-lived ticket without fetching another clip or issuing more grants.
            var request = URLRequest(url: grant.video_url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5)
            request.httpMethod = "HEAD"
            while !Task.isCancelled && player === clip {
                try await Task.sleep(for: .seconds(3))
                guard active, player === clip else { return }
                let (_, response) = try await URLSession.shared.data(for: request)
                guard !Task.isCancelled, player === clip else { return }
                guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                    stop("withdrawn")
                    return
                }
            }
        } catch {
            guard !Task.isCancelled, active, failure == nil else { return }
            stop((error as? APIError)?.error.code == "NOT_FOUND" ? "withdrawn" : "videoFailed")
        }
    }
}
