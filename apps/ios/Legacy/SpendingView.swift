import SwiftUI

func spendText(_ key:String) -> String { NSLocalizedString(key,tableName:"Spending",comment:"") }

struct PaymentPrompt {
    let intent: PaymentIntent
    let proceed: @MainActor () -> Void
}

extension View {
    func nightConfirmation(_ prompt: Binding<PaymentPrompt?>) -> some View {
        confirmationDialog(spendText("nightTitle"),isPresented:Binding(
            get:{prompt.wrappedValue != nil},set:{if !$0 { prompt.wrappedValue=nil }}),
            titleVisibility:.visible,presenting:prompt.wrappedValue) { item in
                Button(String(format:spendText("continue"),storePrice(item.intent.amount))) { item.proceed() }
                Button(spendText("later"),role:.cancel) {}
            } message: { _ in Text(spendText("nightBody")) }
    }
}

struct SpendingView: View {
    let owner: String
    @Environment(Park.self) private var park
    @Environment(\.scenePhase) private var phase
    @State private var data: SpendingStatus?
    @State private var draft=SpendingDraft()
    @State private var capText=""
    @State private var reminderText=""
    @State private var saving=false
    @State private var failure=false
    @State private var saved=false
    @State private var request=UUID()
    private var active: Bool { park.profile?.id==owner && park.profile?.guest==false && !park.offline && phase == .active }

    var body: some View {
        Form {
            if !active {
                Text(park.offline ? storeText("offline") : String(localized:"signInAgain"))
            } else if let data {
                Section(data.day + " · UTC") {
                    LabeledContent(spendText("spent"),value:storePrice(data.spent_minor))
                    LabeledContent(spendText("reserved"),value:storePrice(data.reserved_minor))
                    if let left=data.remaining { LabeledContent(spendText("remaining"),value:storePrice(left)) }
                    Text(spendText("scope")).font(.footnote).foregroundStyle(.secondary)
                }
                Section {
                    limit(spendText("reminder"),text:$reminderText,value:$draft.reminder)
                    Text(spendText("reminderHint")).font(.footnote).foregroundStyle(.secondary)
                    Toggle(spendText("hard"),isOn:$draft.limited)
                    if draft.limited {
                        limit(spendText("cap"),text:$capText,value:$draft.cap)
                        Text(spendText("capHint")).font(.footnote).foregroundStyle(.secondary)
                    }
                }
                Section(spendText("night")) {
                    Text(spendText("nightHint")).font(.footnote)
                    if data.night_confirmation { Label(spendText("needsConfirmation"),systemImage:"moon.stars") }
                }
                Section {
                    Toggle("anonymous",isOn:$draft.anonymous)
                    Text(spendText("hide")).font(.footnote).foregroundStyle(.secondary)
                }
                Button("save"){ Task { await save() } }.disabled(!draft.valid || saving)
                if saved { Label(String(localized:"saved"),systemImage:"checkmark.circle").foregroundStyle(.green) }
                if failure { Text(spendText("failed")).foregroundStyle(.red) }
            } else if failure {
                Text(spendText("failed"))
                Button("retry"){ Task { await load() } }
            } else { ProgressView() }
        }
        .navigationTitle(spendText("title"))
        .disabled(saving)
        .task(id:active) {
            if active { await load() }
            else { request=UUID();data=nil;draft=SpendingDraft() }
        }
        .onChange(of:draft.reminder){_,_ in saved=false}
        .onChange(of:draft.cap){_,_ in saved=false}
        .onChange(of:draft.limited){_,_ in saved=false}
        .onChange(of:draft.anonymous){_,_ in saved=false}
        .refreshable { if active && !saving { await load() } }
    }

    private func limit(_ label: String, text: Binding<String>, value: Binding<Int>) -> some View {
        VStack(alignment:.leading) {
            LabeledContent(label) {
                HStack {
                    Text("USD").foregroundStyle(.secondary)
                    TextField("0.00",text:Binding(get:{text.wrappedValue},set:{ input in
                        text.wrappedValue=input
                        value.wrappedValue=SpendingDraft.parseUSD(input) ?? -1
                    }))
                    .accessibilityLabel(label + " USD")
                    .monospacedDigit().multilineTextAlignment(.trailing)
                    #if os(iOS)
                    .keyboardType(.decimalPad)
                    #endif
                }
            }
            if value.wrappedValue<0 { Text(spendText("amountHint")).font(.footnote).foregroundStyle(.red) }
        }
    }

    private func load() async {
        struct Settings: Decodable { let anonymous: Bool? }
        let key=UUID();request=key
        do {
            let next:SpendingStatus=try await park.client.request(.spendingStatus,owner:owner)
            let settings:Settings=try await park.client.request(.settings,owner:owner)
            guard active,request==key,!Task.isCancelled else {return}
            data=next
            draft=SpendingDraft(status:next,anonymous:settings.anonymous ?? false)
            capText=SpendingDraft.displayUSD(draft.cap)
            reminderText=SpendingDraft.displayUSD(draft.reminder)
            failure=false
        } catch {
            if active,request==key,!Task.isCancelled { failure=true }
        }
    }
    private func save() async {
        guard active,!saving,draft.valid else {return}
        saving=true;saved=false;failure=false;request=UUID()
        defer {saving=false}
        do {
            let _:Empty=try await park.client.request(.updateSettings,body:draft.body(),owner:owner)
            guard active else {return}
            await load()
            saved = !failure && active
        } catch { if active {failure=true} }
    }
}
