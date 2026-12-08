import SwiftUI
import AVKit
import WebKit

struct SeatStatus: Decodable {
    let id:String?, state:String, ahead:Int, available:Bool
    let unavailable_reason:String?, end_reason:String?, deadline_ms:Int64?, cooldown_until:Int64?, retry_at:Int64?, server_ms:Int64
    let camera_grant:String?
}
private struct ToyStep:Decodable {let position:Int}
private final class CameraMessages:NSObject,WKScriptMessageHandler {
    let update:(Bool)->Void
    init(_ update:@escaping(Bool)->Void){self.update=update}
    func userContentController(_ controller: WKUserContentController,didReceive message:WKScriptMessage){
        if message.frameInfo.isMainFrame {update(message.body as? String=="live")}
    }
}
private func configureCamera(_ url:URL,_ message:CameraMessages)->WKWebView {
    let config=WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.mediaTypesRequiringUserActionForPlayback=[]
    #if os(iOS)
    config.allowsInlineMediaPlayback=true
    #endif
    config.userContentController.add(message,name:"cameraState")
    let view=WKWebView(frame:.zero,configuration:config)
    view.load(URLRequest(url:url))
    return view
}
private func stopCamera(_ view:WKWebView){
    view.configuration.userContentController.removeScriptMessageHandler(forName:"cameraState")
    view.stopLoading();view.loadHTMLString("",baseURL:nil)
}
#if os(iOS)
private struct SeatCamera:UIViewRepresentable {
    let url:URL,update:(Bool)->Void
    func makeUIView(context:Context)->WKWebView{configureCamera(url,CameraMessages(update))}
    func updateUIView(_ view:WKWebView,context:Context){}
    static func dismantleUIView(_ view:WKWebView,coordinator:()){stopCamera(view)}
}
#else
private struct SeatCamera:NSViewRepresentable {
    let url:URL,update:(Bool)->Void
    func makeNSView(context:Context)->WKWebView{configureCamera(url,CameraMessages(update))}
    func updateNSView(_ view:WKWebView,context:Context){}
    static func dismantleNSView(_ view:WKWebView,coordinator:()){stopCamera(view)}
}
#endif
struct PlaySeatView:View {
    let pet:Resident
    @Environment(Park.self) var park
    @Environment(\.scenePhase) var phase
    @State private var state:SeatStatus?
    @State private var expires:Date?
    @State private var camera:URL?
    @State private var live=false
    @State private var waiting:AVPlayer?
    @State private var busy=false
    @State private var position:Int?
    @State private var nextCommand=Date.distantPast
    @State private var joined=false
    func setSeat(_ s:SeatStatus) async throws {
        if let previous=state,previous.server_ms>s.server_ms{return}
        let was=state?.id
        state=s
        joined=["active","queued"].contains(s.state)
        expires=s.deadline_ms.map{Date(timeIntervalSinceNow:Double($0-s.server_ms)/1000)}
        if let g=s.camera_grant,s.state=="active",phase == .active {
            var link=URLComponents(url:park.client.origin.appendingPathComponent("play/camera"),resolvingAgainstBaseURL:false)!
            link.fragment=g
            if camera != link.url {live=false;camera=link.url}
            waiting?.pause();waiting=nil
        } else {
            camera=nil;live=false
            if s.state=="queued",waiting==nil,phase == .active {
                let v:Playback=try await park.client.request(.playback,id:pet.habitat,authenticated:false)
                if state?.state=="queued",phase == .active,let first=v.cameras.first,v.online {
                    let player=AVPlayer(url:first.url);player.isMuted=true;waiting=player;player.play()
                }
            } else if s.state != "queued" {waiting?.pause();waiting=nil}
        }
        if was != s.id || s.state != "active" {position=nil}
    }
    func refresh() async throws{
        let s:SeatStatus=try await park.client.request(.queueState,id:pet.habitat)
        if !Task.isCancelled{try await setSeat(s)}
    }
    func watch() async{
        guard phase == .active,!park.offline else{return}
        do {try await refresh()} catch{park.banner=error.localizedDescription}
        while !Task.isCancelled{
            do{try await park.client.events(habitat:pet.habitat){event in
                if ["subscribed","control.queue","control.turn","control.ended","state"].contains(event){try? await refresh()}
            }}catch{if Task.isCancelled{return};try? await Task.sleep(for:.seconds(1))}
        }
    }
    func act(_ f:@escaping @MainActor ()async throws->Void){
        guard !busy else{return};busy=true;Task{await park.action(f);busy=false}
    }
    func leave()async throws{let _:Empty=try await park.client.request(.leaveQueue,id:pet.habitat);joined=false;try await refresh()}
    func release(){waiting?.pause();waiting=nil;camera=nil;live=false;if joined{joined=false;Task{let _:Empty?=try? await park.client.request(.leaveQueue,id:pet.habitat)}}}
    var body:some View{
        List{
            Text("playIntro")
            if let camera {SeatCamera(url:camera){live=$0}.id(camera).aspectRatio(16/9,contentMode:.fit)}
            else if let waiting{VideoPlayer(player:waiting).aspectRatio(16/9,contentMode:.fit)}
            if let s=state{
                if s.state=="queued"{Text(String(format:String(localized:"playAhead"),s.ahead))}
                if let reason=s.end_reason,s.state=="ended"{Text(LocalizedStringKey(reason))}
                if let reason=s.unavailable_reason,!joined {Text(LocalizedStringKey(reason))}
                if s.state=="active",let deadline=expires,let id=s.id{
                    TimelineView(.periodic(from:.now,by:0.25)){ctx in
                        let seconds=Int(ceil(deadline.timeIntervalSince(ctx.date)))
                        VStack(alignment:.leading,spacing:12){
                            Text(String(format:String(localized:"playRemaining"),max(0,seconds))).monospacedDigit()
                            if let position{Text(String(format:String(localized:"playPosition"),position))}
                            HStack{ForEach(["left","pause","right"],id:\.self){mode in Button(LocalizedStringKey("toy."+mode)){act{
                                guard live,deadline>Date(),nextCommand<=Date() else{return}
                                let step:ToyStep=try await park.client.request(.command,id:id,body:payload(["mode":mode,"command_id":UUID().uuidString]))
                                position=step.position;nextCommand=Date().addingTimeInterval(1)
                            }}.buttonStyle(.bordered)}}
                            .disabled(!live || seconds<=0 || busy || park.offline || ctx.date<nextCommand)
                        }
                    }
                }
                if joined {Button("playLeave"){act{try await leave()}}.disabled(busy)}
                else {Button("playJoin"){act{let s:SeatStatus=try await park.client.request(.queue,id:pet.habitat,body:payload());try await setSeat(s)}}.disabled(busy || !s.available || park.offline)}
            }
        }.navigationTitle("playTitle").task(id:String(phase == .active)+String(park.offline)){await watch()}
        .task(id:state?.retry_at){if let t=state?.retry_at,let now=state?.server_ms,t>now {try? await Task.sleep(for:.milliseconds(t-now+100));if !Task.isCancelled,phase == .active{try? await refresh()}}}
        .onDisappear{release()}.onChange(of:phase){_,p in if p == .background{release()}}
        .onChange(of:park.offline){_,off in if off{release()}}
    }
}
