import SwiftUI
struct VoiceNoteView: View {
    let pet:Resident
    @Environment(Park.self) var park
    @Environment(\.scenePhase) var phase
    @State private var draft=VoiceDraft()
    @State private var language=Locale.current.language.languageCode?.identifier=="en" ? "en" : "zh"
    @State private var history:[VoiceStatus]=[]
    @State private var busy=false
    func reload() async throws {let rows:Items<VoiceStatus>=try await park.client.request(.myVoice);history=rows.items.filter{$0.pet==pet.id}}
    var body: some View {
        Form {
            Text("voiceRules")
            Picker("voiceLanguage",selection:$language){Text("English").tag("en");Text("中文").tag("zh");Text("voiceOther").tag("other")}
            Button(draft.recording ? "voiceStop":"voiceRecord"){
                if draft.recording { draft.finish() }
                else {busy=true;Task{await park.action{try await draft.start()};busy=false}}
            }.disabled(busy)
            if let pcm=draft.pcm {
                Text(String(format:"%.1f s",Double(pcm.count)/32000))
                Button("submitReview"){busy=true;Task{await park.action{let _:Empty=try await park.client.request(.submitVoice,id:pet.id,body:payload(["language":language,"pcm16le":pcm.base64EncodedString()]));draft.clear();try await reload()};busy=false}}.disabled(busy || park.offline)
            }
            Section("voiceHistory"){ForEach(history){n in Text(LocalizedStringKey("voice."+n.state))}}
        }.navigationTitle("voiceNote").task{await park.action{try await reload()}}.refreshable{await park.action{try await reload()}}
        .onDisappear{draft.clear()}.onChange(of:phase){_,s in if s == .background {draft.clear()}}
    }
}
