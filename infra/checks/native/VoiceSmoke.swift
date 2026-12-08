import Foundation
import AVFoundation
@main struct VoiceSmoke {
    @MainActor static func main() throws {
        let d=try Data(contentsOf:URL(fileURLWithPath:"tests/fixtures/good-morning.s16le"))
        let dir=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:true)
        defer{try? FileManager.default.removeItem(at:dir)}
        for seconds in [0,11] {
            let pcm=seconds==0 ? d:Data(repeating:57,count:seconds*32000)
            let file=dir.appendingPathComponent("clip-\(seconds).wav")
            var wav=Data()
            func tag(_ s:String){wav.append(Data(s.utf8))}
            func uint<T:FixedWidthInteger>(_ n:T){var v=n.littleEndian;withUnsafeBytes(of:&v){wav.append(contentsOf:$0)}}
            tag("RIFF");uint(UInt32(pcm.count+36));tag("WAVEfmt ");uint(UInt32(16));uint(UInt16(1));uint(UInt16(1));uint(UInt32(16000));uint(UInt32(32000));uint(UInt16(2));uint(UInt16(16));tag("data");uint(UInt32(pcm.count));wav.append(pcm);try wav.write(to:file)
            let recovered=try VoiceDraft.readPCM(file)
            if recovered != pcm.prefix(320000) {let i=zip(recovered,pcm).enumerated().first(where:{$0.element.0 != $0.element.1})?.offset ?? -1; FileHandle.standardError.write(Data("seconds \(seconds) got \(recovered.count) expected \(pcm.prefix(320000).count) differing at \(i) first \(Array(recovered.prefix(16))) expected \(Array(pcm.prefix(16)))\n".utf8));throw VoiceError.recorder}
        }
        print("Native voice WAV extraction preserved all fixture samples and capped an 11-second recording at 10 seconds.")
    }
}
