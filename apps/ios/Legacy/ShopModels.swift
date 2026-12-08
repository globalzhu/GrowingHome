import Foundation

struct ShopPurchase: Decodable, Identifiable {
    let id, name, state, kind: String
    let qty, amount, unit_price: Int
    let expires_ms: Int64?
    let good: String
    let cart_id: String?
    let pet, tracking: String?
    let video_available: Bool
    let refunded_minor, pending_refund_minor: Int?
    let refund_state, ticket_id: String?
    var refunded: Int { refunded_minor ?? 0 }
    var netPaid: Int { ["pending","cancelled"].contains(state) ? 0 : max(0, amount-refunded) }
    var refundLabel: String? {
        if refunded>0 { return String(format:storeText(refunded==amount ? "fullRefund" : "partialRefund"),storePrice(refunded)) }
        return nil
    }

    var playable: Bool { kind == "wish" && state == "served" && video_available }
    var price: String { (Double(amount) / 100).formatted(.currency(code: "USD")) }
}

func storeText(_ key: String) -> String { NSLocalizedString(key, tableName:"Store", comment:"") }
func storePrice(_ minor: Int) -> String { (Double(minor) / 100).formatted(.currency(code:"USD")) }

struct Merchandise: Decodable, Identifiable {
    let id, kind, name, state: String
    let pet: String?
    let price, stock, target, funded: Int
    var limit: Int { state == "open" ? min(20, max(0, stock)) : 0 }
}

struct ShippingAddress: Decodable, Identifiable {
    let id, recipient, delivery: String
}

struct CartOrder: Decodable, Identifiable {
    struct Item: Decodable, Identifiable {
        let id, good, name, state: String
        let qty, unit_price, amount: Int
        let refunded_minor: Int?
        let refund_state: String?
    }
    let id, state, currency: String
    let refunded_minor: Int?
    let fulfillment: String?
    let address: String?
    let created_ms, expires_ms: Int64
    let amount: Int
    let items: [Item]
}

struct StoreBasket {
    struct Line: Identifiable, Equatable {
        let id, name: String
        let price: Int
        var quantity: Int
        var subtotal: Int { price * quantity }
        func available(in goods: [Merchandise]) -> Merchandise? {
            goods.first { $0.id == id && $0.kind == "physical" && $0.limit > 0 }
        }
        func ready(in goods: [Merchandise]) -> Bool {
            guard let item = available(in:goods) else { return false }
            return item.price == price && quantity <= item.limit
        }
    }
    struct Request: Encodable {
        struct Item: Encodable {
            let good: String
            let quantity, expected_price: Int
        }
        let address: String
        let items: [Item]
    }
    private(set) var lines: [Line] = []
    private(set) var key = UUID().uuidString
    private(set) var address = ""
    var count: Int { lines.reduce(0) { $0 + $1.quantity } }
    var total: Int { lines.reduce(0) { $0 + $1.subtotal } }

    mutating func select(_ id: String) {
        if address != id { address = id; key = UUID().uuidString }
    }
    func quantity(_ id: String) -> Int { lines.first { $0.id == id }?.quantity ?? 0 }
    mutating func remove(_ id: String) {
        guard quantity(id) != 0 else { return }
        lines.removeAll { $0.id == id }
        key = UUID().uuidString
    }
    @discardableResult
    mutating func set(_ item: Merchandise, quantity: Int, acceptingPrice: Bool = false) -> Bool {
        guard item.kind == "physical", quantity > 0, quantity <= item.limit else { return false }
        let line = Line(id:item.id, name:item.name, price:item.price, quantity:quantity)
        if let index = lines.firstIndex(where:{ $0.id == item.id }) {
            guard acceptingPrice || lines[index].price == item.price else { return false }
            if lines[index] == line { return true }
            lines[index] = line
        } else {
            guard lines.count < 20 else { return false }
            lines.append(line)
        }
        key = UUID().uuidString
        return true
    }
    func checkout(_ goods: [Merchandise]) -> Request? {
        guard !address.isEmpty, !lines.isEmpty, lines.allSatisfy({ $0.ready(in:goods) }) else { return nil }
        return Request(address:address,items:lines.map { Request.Item(good:$0.id,quantity:$0.quantity,expected_price:$0.price) })
    }
    mutating func reserved(key sent: String) {
        guard key == sent else { return }
        lines.removeAll()
        key = UUID().uuidString
    }
}

struct StoreSnapshot {
    let goods: [Merchandise]
    let addresses: [ShippingAddress]
    let single: [ShopPurchase]
    let groups: [CartOrder]
    var nextExpiry: Int64? { (single.compactMap(\.expires_ms) + groups.map(\.expires_ms)).min() }

    static func load(client: Client, owner: String) async throws -> StoreSnapshot {
        async let products: Items<Merchandise> = client.request(.catalogue,authenticated:false)
        async let addresses: Items<ShippingAddress> = client.request(.addresses,owner:owner)
        async let orders: Items<ShopPurchase> = client.request(.retailOrders,owner:owner)
        async let groups: Items<CartOrder> = client.request(.cartOrders,owner:owner)
        return try await StoreSnapshot(goods:products.items,addresses:addresses.items,
            single:orders.items.filter { $0.state == "pending" && $0.cart_id == nil },
            groups:groups.items.filter { $0.state == "pending" })
    }
}

struct ShipmentStatus: Decodable, Identifiable {
    let id, state: String
    let carrier, tracking: String?
    let shipped_ms, delivered_ms: Int64?
}
