import Foundation
import AVFoundation
@main struct Smoke {
    static func main() async throws {
        let client=Client.shared
        let home:Home=try await client.request(.home,authenticated:false)
        guard let pet=home.pets.first else{throw URLError(.zeroByteResource)}
        let playback:Playback=try await client.request(.playback,id:pet.habitat,authenticated:false)
        let (manifest,_)=try await URLSession.shared.data(from:playback.cameras[0].url)
        guard String(decoding:manifest,as:UTF8.self).hasPrefix("#EXTM3U") else{throw URLError(.cannotParseResponse)}
        if let text=ProcessInfo.processInfo.environment["GH_SHARE_LINK"],let url=URL(string:text) {
            guard let t=ShareRoute.token(from:url) else{throw URLError(.badURL)}
            let r:Receipt=try await client.request(.shared,id:t,authenticated:false)
            let resident:Resident=try await client.request(.pet,id:r.pet,authenticated:false)
            print("Swift resolved a real share URL to its habitat: "+resident.habitat)
            if r.kind=="video" {
                let root=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
                defer{try? FileManager.default.removeItem(at:root)}
                let fixture="native-verification",cache=OfflineLibrary(root:root)
                await cache.activate(fixture)
                // Give the disposable media decoder a synthetic, owner-scoped offline index.
                await cache.save(Profile(id:fixture,nickname:"fixture",guest:true,adult:false),[r],[])
                guard await cache.store(r,for:fixture) != nil else{throw URLError(.downloadDecodingFailedMidStream)}
                let restart=OfflineLibrary(root:root,fetch:{ _ in throw URLError(.notConnectedToInternet) });await restart.activate(fixture)
                guard let local=await restart.cached(r,for:fixture),local.isFileURL else{throw URLError(.fileDoesNotExist)}
                let duration=try await AVURLAsset(url:local).load(.duration).seconds
                guard (20...30).contains(duration) else{throw URLError(.cannotDecodeContentData)}
                print("AVFoundation reopened the downloaded receipt offline with duration "+String(duration)+" seconds.")
            }
        }
        print("Swift client decoded home and signed HLS playback.")
    }
}
