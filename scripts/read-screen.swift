import Foundation
import Vision

for path in CommandLine.arguments.dropFirst() {
    autoreleasepool {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        request.recognitionLanguages = ["en-US", "zh-Hans"]
        request.minimumTextHeight = 0.004
        do {
            try VNImageRequestHandler(url: URL(fileURLWithPath: path)).perform([request])
            let lines = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
            print(String(decoding: try JSONEncoder().encode(lines), as: UTF8.self))
        } catch { print("null") }
    }
}
