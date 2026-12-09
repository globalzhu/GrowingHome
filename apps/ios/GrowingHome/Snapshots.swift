import SwiftUI
import AVKit
import Photos
import UniformTypeIdentifiers
import ImageIO

struct InstantPhoto: Decodable,Identifiable,Hashable {
    let id,pet,camera,frame,sticker:String
    let capture_ms:Double
}
private struct CreatedPhoto:Decodable,Identifiable {let id:String}
private struct PhotoBytes:Decodable {let png_base64:String}
private struct SharePhoto:Transferable {
    let data:Data
    static var transferRepresentation:some TransferRepresentation{
        DataRepresentation(exportedContentType:.png){$0.data}.suggestedFileName(String(localized: "brand.name") + ".png")
    }
}
struct InstantCamera:View {
    let pet:Resident,camera:String,player:AVPlayer?
    @Environment(Park.self) var park
    @State private var frame="garden"
    @State private var options:[ShopOption]=[]
    @State private var expanded=false
    @State private var sticker="leaf"
    @State private var busy=false
    @State private var result:CreatedPhoto?
    @State private var retry:(key:String,body:Data,camera:String,frame:String,sticker:String)?
    var body:some View{
        DisclosureGroup("instantCamera",isExpanded:$expanded){
            Picker("photoFrame",selection:$frame){ForEach(["garden","pond","sunset"]+options.filter{$0.kind=="frame" && $0.owned}.map(\.value),id:\.self){Text(LocalizedStringKey("frame."+$0)).tag($0)}}
            Picker("photoSticker",selection:$sticker){ForEach(["leaf","heart","none"]+options.filter{$0.kind=="sticker" && $0.owned}.map(\.value),id:\.self){Text(LocalizedStringKey("sticker."+$0)).tag($0)}}
            Button("takePhoto"){busy=true;Task{await park.action{
                let current=retry
                let k:String,body:Data
                if let current,current.camera==camera,current.frame==frame,current.sticker==sticker {
                    k=current.key;body=current.body
                } else {
                    var fields:[String:Any]=["camera":camera,"frame":frame,"sticker":sticker]
                    if let stamp=player?.currentItem?.currentDate(){fields["at_ms"]=Int64(stamp.timeIntervalSince1970*1000)}
                    body=try payload(fields);k=UUID().uuidString;retry=(k,body,camera,frame,sticker)
                }
                do {let photo:CreatedPhoto=try await park.client.request(.capture,id:pet.id,body:body,key:k);retry=nil;result=photo}
                catch let error as APIError {if error.error.code=="FRAME_EXPIRED"{retry=nil};throw error}
            };busy=false}}.disabled(busy || park.offline || player==nil)
        }.task(id:expanded){if expanded{
            if let r:Items<ShopOption>=try? await park.client.request(.growthShop){
                options=r.items
                frame=options.first{$0.selected && $0.kind=="frame"}?.value ?? "garden"
                sticker=options.first{$0.selected && $0.kind=="sticker"}?.value ?? "leaf"
            }
        }}.sheet(item:$result){photo in NavigationStack{PhotoCard(id:photo.id)}}
    }
}
private struct AlbumPage:Decodable {let items:[InstantPhoto];let next_cursor:String?}
struct PhotoAlbum:View {
    @Environment(Park.self) var park
    @State private var photos:[InstantPhoto]=[]
    @State private var cursor:String?
    @State private var loading=false
    func load(more:Bool=false) async{guard !loading else{return};loading=true;defer{loading=false};await park.action{
        let q=more ? cursor.map{[URLQueryItem(name:"cursor",value:$0)]} ?? [] : []
        let r:AlbumPage=try await park.client.request(.album,query:q)
        photos=more ? photos+r.items : r.items;cursor=r.next_cursor
    }}
    var body:some View{
        List{
            if photos.isEmpty{Text("emptyAlbum")}
            ForEach(photos){p in NavigationLink{PhotoCard(id:p.id)}label:{
                VStack(alignment:.leading){Text(park.pets.first{$0.id==p.pet}?.name ?? p.pet.capitalized);Text(Date(timeIntervalSince1970:p.capture_ms/1000),format:.dateTime.year().month().day().hour().minute()).font(.caption)}
            }}
            if cursor != nil{Button("morePhotos"){Task{await load(more:true)}}.disabled(loading)}
        }.navigationTitle("photoAlbum").task{await load()}.refreshable{await load()}
    }
}
struct PhotoCard:View {
    let id:String
    @Environment(Park.self) var park
    @State private var image:CGImage?
    @State private var bytes:Data?
    @Environment(\.dismiss) var dismiss
    @State private var confirmDelete=false
    @State private var saving=false
    @State private var feedback=""
    var body:some View{
        VStack(spacing:16){
            if let image,let bytes{
                let shown=Image(decorative:image,scale:1)
                shown.resizable().scaledToFit().accessibilityLabel("instantCamera")
                ShareLink(item:SharePhoto(data:bytes),preview:SharePreview(String(localized: "brand.name"),image:shown)){Label("share",systemImage:"square.and.arrow.up")}
                Button("saveToPhotos"){saving=true;Task{
                    let auth=await PHPhotoLibrary.requestAuthorization(for:.addOnly)
                    if auth == .authorized || auth == .limited {
                        do{try await PHPhotoLibrary.shared().performChanges{
                            PHAssetCreationRequest.forAsset().addResource(with:.photo,data:bytes,options:nil)
                        };feedback="photoSaved"}catch{feedback="photoSaveFailed"}
                    }else{feedback="photoPermission"}
                    saving=false
                }}.disabled(saving)
                Button("removePhoto",role:.destructive){confirmDelete=true}
            } else if feedback.isEmpty{ProgressView()}
            if !feedback.isEmpty{Text(LocalizedStringKey(feedback))}
        }.confirmationDialog("removePhoto",isPresented:$confirmDelete){Button("removePhoto",role:.destructive){Task{await park.action{let _:Empty=try await park.client.request(.removeSnapshot,id:id);dismiss()}}}}.padding().navigationTitle("instantCamera").task(id:id){await park.action{
            do{let r:PhotoBytes=try await park.client.request(.snapshotImage,id:id)
                guard let d=Data(base64Encoded:r.png_base64),let src=CGImageSourceCreateWithData(d as CFData,nil),let cg=CGImageSourceCreateImageAtIndex(src,0,nil) else{feedback="photoLoadFailed";return}
                bytes=d;image=cg
            }catch{feedback="photoLoadFailed";throw error}
        }}
    }
}
