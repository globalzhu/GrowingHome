import SwiftUI

struct MarketView: View {
    let owner: String
    var resident: String?
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var snapshot: StoreSnapshot?
    @State private var revision = UUID()
    @State private var busy = false
    @State private var prompt:PaymentPrompt?
    @State private var failure: String?
    @State private var tab = 0
    @State private var recipient = ""
    @State private var delivery = ""
    @State private var quantities: [String:Int] = [:]
    @State private var attempt: (id:String, qty:Int, price:Int, key:String)?

    private var member: Bool { park.profile?.id == owner && park.profile?.guest == false }
    private var ready: Bool { member && !park.offline && !busy && phase == .active }
    private var adult: Bool { park.profile?.adult == true }
    private var basket: StoreBasket { park.basket }

    var body: some View {
        Group {
            if !member { ContentUnavailableView("signInAgain",systemImage:"lock") }
            else if park.offline { ContentUnavailableView(storeText("offline"),systemImage:"wifi.slash") }
            else {
                List {
                    NavigationLink { ShopOrders(owner:owner).id(owner) } label: {
                        Label(String(localized:"orders",table:"WishVideo"),systemImage:"shippingbox")
                    }
                    if resident == nil { VisitsLink(owner: owner) }
                    if let failure {
                        Text(failure).foregroundStyle(.red)
                        Button("retry") { Task { await reload() } }
                    }
                    if let data = snapshot {
                        if !adult { Text("ADULT_REQUIRED") }
                        pending(data)
                        if resident == nil {
                            Picker(storeText("browse"), selection:$tab) {
                                Text(storeText("products")).tag(0)
                                Text(storeText("wish")).tag(1)
                                Text(String(format:storeText("bag"),basket.count)).tag(2)
                            }.pickerStyle(.segmented)
                        }
                        if resident != nil || tab == 1 { wishes(data) }
                        else if tab == 0 { catalogue(data) }
                        else { cart(data) }
                    } else if failure == nil { ProgressView() }
                }
                .disabled(busy)
                .refreshable { if ready { await reload() } }
            }
        }
        .nightConfirmation($prompt)
        .onChange(of:member){_,isMember in if !isMember { prompt=nil }}
        .navigationTitle(resident == nil ? String(localized:"shop") : storeText("wish"))
        .overlay { if busy { ProgressView().padding().background(.regularMaterial,in:Capsule()) } }
        .task(id:String(phase == .active) + String(member) + String(park.offline)) {
            if ready { await reload() }
            if !member { snapshot=nil;recipient="";delivery="";attempt=nil;quantities=[:] }
        }
        .task(id:snapshot?.nextExpiry) {
            guard let stamp=snapshot?.nextExpiry else { return }
            let wait = Double(stamp)/1000 - Date().timeIntervalSince1970
            try? await Task.sleep(for:.seconds(max(1,wait+0.3)))
            if !Task.isCancelled && ready { await reload() }
        }
    }

    @ViewBuilder private func pending(_ data: StoreSnapshot) -> some View {
        ForEach(data.groups) { order in
            Section(storeText("reserved")) {
                ForEach(order.items) { row in
                    LabeledContent(row.name + " × " + String(row.qty),value:storePrice(row.amount))
                }
                if let address = data.addresses.first(where:{ $0.id == order.address }) {
                    Text(address.recipient + " · " + address.delivery).font(.footnote)
                }
                payment(order.id, group:true, amount:order.amount, expires:order.expires_ms)
            }
        }
        ForEach(data.single) { row in
            Section(storeText("reserved")) {
                Text(row.name + " × " + String(row.qty))
                payment(row.id, group:false, amount:row.amount, expires:row.expires_ms)
            }
        }
    }

    @ViewBuilder private func payment(_ id: String, group: Bool, amount: Int, expires: Int64?) -> some View {
        LabeledContent(storeText("total"),value:storePrice(amount)).font(.headline)
        if let expires {
            let date = Date(timeIntervalSince1970:Double(expires)/1000)
            LabeledContent(storeText("expires")) { Text(date, style:.timer).monospacedDigit() }
        }
        Button("confirmSandbox") { settle(id,group:group,pay:true,amount:amount) }.disabled(!adult)
        Button("cancelHold",role:.destructive) { settle(id,group:group,pay:false,amount:amount) }
    }

    private func settle(_ id: String, group: Bool, pay: Bool, amount:Int, confirmed:Bool=false) {
        let operation: Operation = group ? (pay ? .cartPay : .cartCancel) : (pay ? .retailPay : .cancelRetail)
        perform {
            let intent=PaymentIntent(kind:group ? .cart : .retail,id:id,owner:owner,amount:amount)
            do {
                let body=try await intent.body(client:park.client,confirmed:confirmed)
                let _:Empty=try await park.client.request(operation,id:id,body:body,key:id + (pay ? "-pay" : "-cancel"),owner:owner)
            } catch let e as APIError where pay && !confirmed && e.error.code=="NIGHT_CONFIRMATION_REQUIRED" {
                guard member else {return}
                prompt=PaymentPrompt(intent:intent) { settle(id,group:group,pay:true,amount:amount,confirmed:true) }
                return
            }
            guard member else { return }
            if pay { park.banner=String(localized:"paid") }
            attempt=nil
        }
    }

    private func catalogue(_ data: StoreSnapshot) -> some View {
        let goods = data.goods.filter { $0.kind == "physical" }
        return Section(storeText("products")) {
            if goods.isEmpty { Text(storeText("empty")) }
            ForEach(goods) { item in
                let count = basket.quantity(item.id)
                VStack(alignment:.leading,spacing:9) {
                    productHeader(item)
                    Button {
                        if !park.basket.set(item,quantity:count+1) { tab=2 }
                    } label:{
                        Label(count == 0 ? storeText("add") : String(format:storeText("more"),count),
                              systemImage:"cart.badge.plus")
                    }.buttonStyle(.bordered).disabled(!adult || count >= item.limit || (count == 0 && basket.lines.count >= 20))
                }
            }
            if basket.lines.count >= 20 { Text(storeText("full")) }
            if !basket.lines.isEmpty { Button(storeText("review")) { tab=2 } }
        }
    }

    private func productHeader(_ item: Merchandise) -> some View {
        VStack(alignment:.leading,spacing:6) {
            Text(item.name).font(.headline)
            if let pet = park.pets.first(where:{ $0.id == item.pet }) {
                Label(pet.name,systemImage:"pawprint").font(.subheadline)
            }
            HStack {
                Text(storePrice(item.price)).bold()
                Spacer()
                Text(item.limit > 0 ? String(format:storeText("left"),item.stock) : storeText("soldOut"))
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    private func wishes(_ data: StoreSnapshot) -> some View {
        let goods = data.goods.filter { $0.kind == "wish" && (resident == nil || $0.pet == resident) }
        return Section(storeText("wish")) {
            if goods.isEmpty { Text(storeText("empty")) }
            ForEach(goods) { item in
                let qty = min(quantities[item.id] ?? 1, max(1,item.limit))
                VStack(alignment:.leading,spacing:9) {
                    productHeader(item)
                    ProgressView(value:Double(item.funded),total:Double(max(1,item.target)))
                    Text(storePrice(item.funded) + " / " + storePrice(item.target)).font(.footnote)
                    if item.limit > 0 {
                        Stepper(String(format:storeText("shares"),qty),
                            value:Binding(get:{qty},set:{quantities[item.id]=$0}),in:1...item.limit)
                        Button(storeText("pledge") + " · " + storePrice(item.price*qty)) { reserveWish(item,qty) }
                            .buttonStyle(.borderedProminent)
                            .disabled(!adult || data.single.contains { $0.good == item.id })
                    }
                }
            }
        }
    }

    private func reserveWish(_ item: Merchandise, _ qty: Int) {
        if attempt?.id != item.id || attempt?.qty != qty || attempt?.price != item.price {
            attempt=(item.id,qty,item.price,UUID().uuidString)
        }
        guard let attempt else { return }
        perform {
            let body=try payload(["good":item.id,"quantity":qty,"expected_price":item.price])
            let _: Empty = try await park.client.request(.purchase,body:body,key:attempt.key,owner:owner)
            guard member else { return }
            self.attempt=nil;quantities[item.id]=nil
        }
    }

    @ViewBuilder private func cart(_ data: StoreSnapshot) -> some View {
        Section(storeText("review")) {
            if basket.lines.isEmpty {
                Text(storeText("emptyCart"))
                Button(storeText("browse")) { tab=0 }
            }
            ForEach(basket.lines) { line in
                VStack(alignment:.leading,spacing:8) {
                    LabeledContent(line.name,value:storePrice(line.subtotal)).font(.headline)
                    if let item=line.available(in:data.goods) {
                        if line.price != item.price || line.quantity > item.limit {
                            Text(String(format:storeText("changed"),storePrice(item.price),item.stock)).foregroundStyle(.orange)
                            Button(storeText("accept")) {
                                park.basket.set(item,quantity:min(line.quantity,item.limit),acceptingPrice:true)
                            }.buttonStyle(.bordered)
                        } else {
                            Stepper(storePrice(line.price) + " × " + String(line.quantity),
                                value:Binding(get:{line.quantity},set:{park.basket.set(item,quantity:$0)}),in:1...item.limit)
                        }
                    } else { Text(storeText("unavailable")).foregroundStyle(.secondary) }
                    Button(storeText("remove"),role:.destructive) { park.basket.remove(line.id) }.buttonStyle(.borderless)
                }
            }
        }
        if !basket.lines.isEmpty {
            addresses(data)
            Section {
                LabeledContent(storeText("total"),value:storePrice(basket.total)).font(.headline)
                Button(storeText("reserve")) { checkout(data) }
                    .disabled(!adult || basket.checkout(data.goods) == nil)
            } footer: { Text(storeText("holdInfo")) }
        }
    }

    private func addresses(_ data: StoreSnapshot) -> some View {
        Section("addresses") {
            ForEach(data.addresses) { address in
                Button { park.basket.select(address.id) } label: {
                    Label(address.recipient+" · "+address.delivery,systemImage:basket.address==address.id ? "checkmark.circle.fill":"circle")
                }
            }
            TextField("recipient",text:$recipient)
            TextField("delivery",text:$delivery,axis:.vertical)
            Button("saveAddress") {
                perform {
                    let address: ShippingAddress = try await park.client.request(.address,
                        body:payload(["recipient":recipient,"delivery":delivery]),owner:owner)
                    guard member else { return }
                    park.basket.select(address.id);recipient="";delivery=""
                }
            }.disabled(!(1...80).contains(recipient.trimmingCharacters(in:.whitespacesAndNewlines).count)
                || !(5...250).contains(delivery.trimmingCharacters(in:.whitespacesAndNewlines).count))
        }
    }

    private func checkout(_ data: StoreSnapshot) {
        guard let request=basket.checkout(data.goods) else { return }
        let key=basket.key
        perform {
            let _: CartOrder = try await park.client.request(.cartCheckout,
                body:JSONEncoder().encode(request),key:key,owner:owner)
            guard member else { return }
            park.basket.reserved(key:key)
        }
    }

    private func perform(_ block: @escaping @MainActor () async throws -> Void) {
        guard ready else { return }
        busy=true;failure=nil;revision=UUID()
        Task {
            defer { busy=false }
            var errorMessage: String?
            do { try await block() }
            catch is CancellationError { return }
            catch let e as APIError {
                errorMessage = NSLocalizedString(e.error.code,tableName:"Store",value:e.localizedDescription,comment:"")
            } catch { errorMessage=storeText("uncertain") }
            guard member else { return }
            await reload()
            if let errorMessage { failure=errorMessage }
        }
    }

    private func reload() async {
        guard member && !park.offline else { return }
        let request=UUID();revision=request
        do {
            let data=try await StoreSnapshot.load(client:park.client,owner:owner)
            guard !Task.isCancelled, request == revision, member else { return }
            snapshot=data;failure=nil
            if !data.addresses.contains(where:{ $0.id == basket.address }) {
                park.basket.select(data.addresses.first?.id ?? "")
            }
        } catch {
            if !Task.isCancelled, request == revision { failure=storeText("failed");snapshot=nil }
        }
    }
}
