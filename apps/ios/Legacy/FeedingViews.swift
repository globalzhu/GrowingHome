import SwiftUI

func feedText(_ key: String) -> String { NSLocalizedString(key,tableName:"Feeding",comment:"") }
private func invoice(_ key: String) -> String { NSLocalizedString(key,tableName:"MessageCenter",comment:"") }

struct MealOption: View {
    let slot: Meal
    let sponsored: Bool
    var body: some View {
        VStack(alignment:.leading,spacing:6) {
            HStack {
                Text(slot.product_name ?? residentText(slot.kind)).font(.headline)
                Spacer()
                Text(sponsored && slot.kind == "snack" ? String(localized:"sponsored") : storePrice(slot.amount_minor)).bold()
            }
            HStack {
                Label(slot.kind == "meal" ? slot.timeUTC : feedText("snackTime"),
                      systemImage:slot.kind == "meal" ? "clock" : "leaf")
                if let grams=slot.grams {
                    Text(String(format:feedText(slot.kind=="meal" ? "whole" : "portion"),grams))
                }
            }.font(.caption).foregroundStyle(.secondary)
            if let method = slot.preparation, method != "automatic" {
                Label(feedText(method),systemImage:"person.crop.circle").font(.caption)
            }
            if slot.open {
                Text(String(format:feedText(slot.kind=="meal" ? "seats" : "left"),slot.remaining)).font(.subheadline)
            } else {
                Text(feedText("status." + (slot.status ?? "full"))).font(.subheadline)
            }
        }.multilineTextAlignment(.leading).padding(.vertical,5)
    }
}

struct HoldActions: View {
    let order: Order
    let busy: Bool
    let settle: (Bool) -> Void
    var body: some View {
        TimelineView(.periodic(from:.now,by:1)) { clock in
            if order.payable(at:clock.date), let end=order.deadline {
                LabeledContent(feedText("reserved")) { Text(end,style:.timer).monospacedDigit() }
                Button("confirmSandbox") { settle(true) }.buttonStyle(.borderedProminent).disabled(busy)
            } else {
                Text(feedText("expired")).font(.footnote)
            }
        }
        Button("cancelHold",role:.destructive) { settle(false) }.buttonStyle(.borderless).disabled(busy)
    }
}

struct FeedingOrders: View {
    let owner: String
    var onlyPet: String?
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var orders: [Order]?
    @State private var revision = UUID()
    @State private var selected: Order?
    @State private var prompt:PaymentPrompt?
    @State private var busy=false
    @State private var failure: String?
    private var active: Bool { park.profile?.id == owner && !park.offline && phase == .active }
    var body: some View {
        List {
            if !active { Text(park.offline ? storeText("offline") : String(localized:"signInAgain")) }
            else {
                if let failure {
                    Text(failure).foregroundStyle(.red)
                    Button("retry"){Task{await load()}}
                }
                if let orders {
                    if orders.isEmpty { Text(feedText("noOrders")) }
                    ForEach(orders) { order in row(order) }
                } else if failure == nil { ProgressView() }
            }
        }.navigationTitle(feedText("myOrders"))
        .nightConfirmation($prompt)
        .refreshable { await load() }
        .task(id:active) {
            if !active { orders=nil;selected=nil;prompt=nil;return }
            await load()
            while !Task.isCancelled && active {
                try? await Task.sleep(for:.seconds(8))
                if !Task.isCancelled, orders?.contains(where:{ $0.state=="paid" || $0.state=="pending" || ($0.state=="served" && $0.receipt_id==nil) }) == true && !busy {
                    await load()
                }
            }
        }
        .confirmationDialog(feedText("refundTitle"),isPresented:Binding(get:{selected != nil},set:{if !$0 {selected=nil}}),titleVisibility:.visible,presenting:selected) { order in
            Button(feedText("withdraw"),role:.destructive) { settle(order,false) }
        } message: { order in
            Text(order.amount_minor == 0 ? feedText("sponsorCancellation") : String(format:feedText("refundBody"),storePrice(order.amount_minor-(order.refunded_minor ?? 0))))
        }
    }

    @ViewBuilder private func row(_ order: Order) -> some View {
        Section {
            VStack(alignment:.leading,spacing:6) {
                HStack {
                    Text(order.product_name ?? residentText(order.kind ?? "meal")).bold()
                    Spacer()
                    Text(order.amount_minor == 0 ? String(localized:"sponsored") : storePrice(order.amount_minor))
                }
                if let animal = park.pets.first(where: { $0.id == order.pet }) {
                    Label(animal.name,systemImage:"pawprint")
                }
                if order.kind == "meal", let ms = order.due_ms {
                    Text(Date(timeIntervalSince1970:Double(ms)/1000).formatted(date:.abbreviated,time:.shortened))
                } else if let day = order.service_day { Text(day + " UTC") }
                LabeledContent(invoice("state"),value:invoice("state." + order.state))
                OrderPreferences(order:order)
                if let refunded=order.refunded_minor,refunded>0 {
                    LabeledContent(feedText("refunded"),value:storePrice(refunded))
                }
                if order.state == "paid" {
                    if let rank=order.queue_position { Text(String(format:feedText("position"),rank)) }
                    if let status=order.execution { Text(feedText("job."+status)).font(.footnote) }
                    if order.kind=="snack", let start=order.waiting_since_ms {
                        LabeledContent(feedText("waitUntil")) { Text(Date(timeIntervalSince1970:Double(start)/1000+1800),style:.time) }
                    } else if order.execution=="deferred",let ms=order.deferred_until_ms {
                        Text(Date(timeIntervalSince1970:Double(ms)/1000).formatted(date:.abbreviated,time:.shortened))
                    }
                }
                Text(order.id).font(.caption2).foregroundStyle(.secondary).textSelection(.enabled)
            }
            if order.state == "pending" {
                HoldActions(order:order,busy:busy){pay in settle(order,pay)}
            } else if order.cancellable {
                Button(feedText("withdraw"),role:.destructive){ selected=order }.disabled(busy)
            } else if order.state == "served" {
                if let id=order.receipt_id,let receipt=park.receipts.first(where:{$0.id==id}) {
                    NavigationLink("receipts"){ ReceiptView(receipt:receipt) }
                } else { Text(String(localized:"preparing",table:"Celebrations")) }
            }
        }
    }

    private func load() async {
        guard active else { return }
        let key=UUID();revision=key
        do {
            let page: Items<Order> = try await park.client.request(.orders,owner:owner)
            guard active,revision==key,!Task.isCancelled else { return }
            let visible=page.items.filter {onlyPet == nil || $0.pet==onlyPet}
            orders=visible;failure=nil
            if visible.contains(where:{ order in
                order.receipt_id.map { id in !park.receipts.contains(where:{$0.id==id}) } ?? false
            }) { try await park.reloadReceipts() }
        } catch {
            if active && revision==key && !Task.isCancelled { failure=feedText("failed") }
        }
    }

    private func settle(_ order: Order,_ pay: Bool,confirmed:Bool=false) {
        guard !busy,active,order.cancellable,!pay || order.payable() else { return }
        busy=true;revision=UUID()
        Task {
            defer {busy=false}
            var errorText:String?
            let intent=PaymentIntent(kind:.feeding,id:order.id,owner:owner,amount:order.amount_minor)
            do {
                let body=try await intent.body(client:park.client,confirmed:confirmed)
                let _: Order = try await park.client.request(pay ? .pay : .cancel,id:order.id,body:body,key:order.id,owner:owner)
            } catch let e as APIError where pay && !confirmed && e.error.code=="NIGHT_CONFIRMATION_REQUIRED" {
                if active {prompt=PaymentPrompt(intent:intent){settle(order,true,confirmed:true)}}
                return
            } catch let e as APIError where ["SPENDING_LIMIT","NIGHT_CONFIRMATION_REQUIRED","ORDER_NOT_PENDING","PAYMENT_MISMATCH"].contains(e.error.code) {
                errorText=e.localizedDescription
            } catch {errorText=feedText("checkResult")}
            guard active else {return}
            await load()
            if let errorText {failure=errorText}
            await park.refreshGrowth()
        }
    }
}

func sponsorLabel(_ name: String) -> String { name=="Anonymous" ? feedText("friend") : name }

struct FeedingPreference {
    var anonymous=false
    var message=""
    var timeout="next_meal"
    var tooLong:Bool { message.trimmingCharacters(in:.whitespacesAndNewlines).utf16.count>80 }
    func identity(for slot:Meal)->String {
        String(anonymous) + "/" + (slot.kind=="snack" ? timeout : message.trimmingCharacters(in:.whitespacesAndNewlines))
    }
}

struct FeedingPreferences:View {
    @Binding var draft:FeedingPreference
    let meals:[Meal]
    let usingVoucher,absent:Bool
    var body:some View {
        if meals.contains(where:{$0.open && (!usingVoucher || $0.kind=="snack")}) {
            Section {
                Toggle(feedText("anonymous"),isOn:$draft.anonymous)
                Text(feedText("privacy")).font(.footnote).foregroundStyle(.secondary)
                if !usingVoucher && meals.contains(where:{$0.open && $0.kind=="meal"}) {
                    TextField(feedText("note"),text:$draft.message,axis:.vertical).lineLimit(1...3)
                    Text(feedText(draft.tooLong ? "long" : "approval")).font(.footnote).foregroundStyle(draft.tooLong ? Color.red : Color.secondary)
                }
                if meals.contains(where:{$0.open && $0.kind=="snack"}) {
                    if absent { Label(feedText("away"),systemImage:"pawprint").font(.footnote) }
                    Picker(feedText("timeout"),selection:$draft.timeout){
                        Text(feedText("next_meal")).tag("next_meal")
                        Text(feedText("refund")).tag("refund")
                    }
                    Text(feedText("policy")).font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
    }
}

struct OrderPreferences:View {
    let order:Order
    var body:some View {
        if order.anonymous==true { Label(feedText("anonymous"),systemImage:"eye.slash").font(.footnote) }
        if let state=order.message_state { Text(feedText("note."+state)).font(.footnote) }
        if order.kind=="snack",let action=order.timeout_action,["paid","pending"].contains(order.state) {
            LabeledContent(feedText("timeout"),value:feedText(order.deferred_until_ms == nil ? action : "refund")).font(.footnote)
        }
    }
}
