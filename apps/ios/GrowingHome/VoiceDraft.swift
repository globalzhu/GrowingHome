import AVFoundation
import SwiftUI

enum VoiceError: LocalizedError {
    case microphone, recorder
    var errorDescription: String? { String(localized: self == .microphone ? "voicePermission" : "voiceFailed") }
}
struct VoiceStatus: Decodable, Identifiable { let id, pet, state: String }
@MainActor @Observable final class VoiceDraft {
    private var recorder: AVAudioRecorder?
    private var url: URL?
    private var stopTask: Task<Void,Never>?
    private var generation=0
    var recording=false
    var pcm: Data?
    func start() async throws {
        clear()
        let current=generation
        #if os(iOS)
        guard await AVAudioApplication.requestRecordPermission() else {throw VoiceError.microphone}
        guard current == generation else {throw CancellationError()}
        let session=AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode:.default)
        try session.setActive(true)
        #else
        guard await AVCaptureDevice.requestAccess(for:.audio) else {throw VoiceError.microphone}
        guard current == generation else {throw CancellationError()}
        #endif
        do {
            let file=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString+".wav")
            url=file
            let r=try AVAudioRecorder(url:file,settings:[AVFormatIDKey:kAudioFormatLinearPCM, AVSampleRateKey:16000, AVNumberOfChannelsKey:1, AVLinearPCMBitDepthKey:16, AVLinearPCMIsFloatKey:false, AVLinearPCMIsBigEndianKey:false])
            recorder=r
            guard r.record(forDuration:10) else {throw VoiceError.recorder}
            recording=true
            stopTask=Task { [weak self] in
                while !Task.isCancelled, r.isRecording {try? await Task.sleep(for:.milliseconds(100))}
                if !Task.isCancelled {self?.finish()}
            }
        } catch {clear();throw error}
    }
    static func readPCM(_ url:URL) throws -> Data {
        let f=try AVAudioFile(forReading:url, commonFormat:.pcmFormatInt16, interleaved:true)
        guard f.processingFormat.channelCount==1, f.processingFormat.sampleRate==16000, f.length>0,
              let b=AVAudioPCMBuffer(pcmFormat:f.processingFormat,frameCapacity:4096) else {throw VoiceError.recorder}
        let limit=Int(min(160000,f.length))*2
        var result=Data()
        while result.count<limit {
            try f.read(into:b,frameCount:min(b.frameCapacity,UInt32((limit-result.count)/2)))
            guard let samples=b.int16ChannelData,b.frameLength>0 else {break}
            result.append(Data(bytes:samples[0],count:Int(b.frameLength)*2))
        }
        guard result.count==limit else {throw VoiceError.recorder}
        return result
    }
    func finish() {
        stopTask?.cancel();stopTask=nil
        recorder?.stop();recorder=nil;recording=false
        if let url {pcm=try? Self.readPCM(url);try? FileManager.default.removeItem(at:url)}
        url=nil
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false,options:.notifyOthersOnDeactivation)
        #endif
    }
    func clear() {generation+=1; if recorder != nil || url != nil {finish()};pcm=nil}
}
