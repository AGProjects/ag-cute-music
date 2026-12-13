// The phone's own music on iOS (src/local.ts), as Android's MediaLibrary.kt: rows of tracks with their tags, covers,
// lyrics, VU levels (the same JSON as GET /levels) and technical data. Three sources:
//   music   the Music app's songs (MPMediaLibrary: synced from a computer, purchases downloaded; Apple Music and
//           iCloud-only ones, and those with DRM, cannot be played by another app: left out), with the user's leave
//   files   the app's own folder (On My iPhone > AG CuteMusic in Files; the app in Finder's file sharing)
//   folder  a folder picked in Files (iCloud Drive, a USB drive, a server), kept by a security-scoped bookmark
// Ids: m:<persistent id> (music), f:<path> (files), p:<path> (folder). Tags of files: AVFoundation's (MP3, AAC, ALAC,
// WAV, AIFF), FLAC's Vorbis comments and picture read here; read once, kept by size and time (Caches/local-rows.json).

#import <AVFoundation/AVFoundation.h>
#import <CommonCrypto/CommonDigest.h>
#import <MediaPlayer/MediaPlayer.h>
#import <React/RCTBridgeModule.h>
#import <React/RCTUtils.h>
#import <UIKit/UIKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

#pragma clang diagnostic ignored "-Wdeprecated-declarations"     // (asset.metadata, tracksWithMediaType: synchronous, on a worker)

static NSString *const BOOKMARK = @"AGMediaLibrary.folderBookmark";

static NSSet<NSString *> *AudioExtensions(void)
{
    static NSSet *extensions;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        extensions = [NSSet setWithArray:@[@"mp3", @"m4a", @"aac", @"alac", @"flac", @"wav", @"aif", @"aiff", @"aifc", @"caf", @"mp4"]];
    });
    return extensions;
}

static NSString *SHA1(NSString *text)
{
    NSData *data = [text dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char digest[CC_SHA1_DIGEST_LENGTH];
    CC_SHA1(data.bytes, (CC_LONG)data.length, digest);
    NSMutableString *hex = [NSMutableString stringWithCapacity:CC_SHA1_DIGEST_LENGTH * 2];
    for (int i = 0; i < CC_SHA1_DIGEST_LENGTH; i++) {
        [hex appendFormat:@"%02x", digest[i]];
    }
    return hex;
}

static NSString *CacheDirectory(NSString *name)
{
    NSString *base = NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES).firstObject;
    NSString *path = [base stringByAppendingPathComponent:name];
    [NSFileManager.defaultManager createDirectoryAtPath:path withIntermediateDirectories:YES attributes:nil error:nil];
    return path;
}

static int LeadingNumber(NSString *text)
{
    return text.length ? text.intValue : 0;        // "3/12" -> 3, "2011-04-02" -> 2011
}

static int Year(NSString *text)
{
    NSRegularExpression *year = [NSRegularExpression regularExpressionWithPattern:@"\\d{4}" options:0 error:nil];
    NSTextCheckingResult *match = text ? [year firstMatchInString:text options:0 range:NSMakeRange(0, text.length)] : nil;
    return match ? [text substringWithRange:match.range].intValue : 0;
}

static NSString *Clean(NSString *text)
{
    return [[text ?: @"" stringByReplacingOccurrencesOfString:@"/" withString:@"-"]
            stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
}

// ID3's genre: "(17)" or "(17)Rock" or "Rock"
static NSString *Genre(NSString *text)
{
    if (!text.length) {
        return @"";
    }
    NSRegularExpression *numbered = [NSRegularExpression regularExpressionWithPattern:@"^\\((\\d+)\\)(.*)$" options:0 error:nil];
    NSTextCheckingResult *match = [numbered firstMatchInString:text options:0 range:NSMakeRange(0, text.length)];
    if (!match) {
        return text;
    }
    NSString *rest = [text substringWithRange:[match rangeAtIndex:2]];
    if (rest.length) {
        return rest;
    }
    static NSArray *ID3;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        ID3 = @[@"Blues", @"Classic Rock", @"Country", @"Dance", @"Disco", @"Funk", @"Grunge", @"Hip-Hop", @"Jazz", @"Metal",
                @"New Age", @"Oldies", @"Other", @"Pop", @"R&B", @"Rap", @"Reggae", @"Rock", @"Techno", @"Industrial",
                @"Alternative", @"Ska", @"Death Metal", @"Pranks", @"Soundtrack", @"Euro-Techno", @"Ambient", @"Trip-Hop",
                @"Vocal", @"Jazz+Funk", @"Fusion", @"Trance", @"Classical", @"Instrumental", @"Acid", @"House", @"Game",
                @"Sound Clip", @"Gospel", @"Noise", @"Alternative Rock", @"Bass", @"Soul", @"Punk", @"Space", @"Meditative",
                @"Instrumental Pop", @"Instrumental Rock", @"Ethnic", @"Gothic", @"Darkwave", @"Techno-Industrial",
                @"Electronic", @"Pop-Folk", @"Eurodance", @"Dream", @"Southern Rock", @"Comedy", @"Cult", @"Gangsta",
                @"Top 40", @"Christian Rap", @"Pop/Funk", @"Jungle", @"Native American", @"Cabaret", @"New Wave",
                @"Psychedelic", @"Rave", @"Showtunes", @"Trailer", @"Lo-Fi", @"Tribal", @"Acid Punk", @"Acid Jazz", @"Polka",
                @"Retro", @"Musical", @"Rock & Roll", @"Hard Rock"];
    });
    int index = [text substringWithRange:[match rangeAtIndex:1]].intValue;
    return index >= 0 && index < (int)ID3.count ? ID3[index] : @"";
}

// iTunes' trkn / disk: 8 bytes, the number at 2-3
static int ITunesNumber(id value)
{
    if ([value isKindOfClass:NSData.class] && [(NSData *)value length] >= 4) {
        const unsigned char *bytes = [(NSData *)value bytes];
        return bytes[2] << 8 | bytes[3];
    }
    if ([value isKindOfClass:NSNumber.class]) {
        return [value intValue];
    }
    if ([value isKindOfClass:NSString.class]) {
        return LeadingNumber(value);
    }
    return 0;
}

#pragma mark - FLAC (AVFoundation plays it but tells none of its tags)

@interface AGFlac : NSObject
@property (nonatomic) BOOL valid;
@property (nonatomic) int rate, channels, bits;
@property (nonatomic) uint64_t samples;
@property (nonatomic, strong) NSMutableDictionary<NSString *, NSString *> *comments;     // upper-case keys
@property (nonatomic, strong) NSData *picture;
@end

@implementation AGFlac

+ (instancetype)read:(NSURL *)url pictures:(BOOL)pictures
{
    AGFlac *flac = [AGFlac new];
    flac.comments = [NSMutableDictionary dictionary];
    NSFileHandle *file = [NSFileHandle fileHandleForReadingFromURL:url error:nil];
    if (!file) {
        return flac;
    }
    @try {
        NSData *magic = [file readDataOfLength:4];
        if (magic.length < 4 || memcmp(magic.bytes, "fLaC", 4) != 0) {
            return flac;
        }
        BOOL last = NO;
        while (!last) {
            NSData *header = [file readDataOfLength:4];
            if (header.length < 4) {
                break;
            }
            const unsigned char *h = header.bytes;
            last = (h[0] & 0x80) != 0;
            int type = h[0] & 0x7f;
            uint32_t length = (uint32_t)h[1] << 16 | (uint32_t)h[2] << 8 | h[3];
            if (type == 0 || type == 4 || (type == 6 && pictures && flac.picture == nil)) {
                NSData *block = [file readDataOfLength:length];
                if (block.length < length) {
                    break;
                }
                if (type == 0) {
                    [flac streamInfo:block];
                } else if (type == 4) {
                    [flac vorbisComments:block];
                } else {
                    [flac pictureBlock:block];
                }
            } else {
                [file seekToFileOffset:file.offsetInFile + length];
            }
        }
    } @catch (NSException *e) {
    } @finally {
        [file closeFile];
    }
    return flac;
}

- (void)streamInfo:(NSData *)block
{
    if (block.length < 18) {
        return;
    }
    const unsigned char *b = block.bytes;
    self.rate = (int)((uint32_t)b[10] << 12 | (uint32_t)b[11] << 4 | b[12] >> 4);
    self.channels = ((b[12] >> 1) & 0x07) + 1;
    self.bits = (((b[12] & 0x01) << 4) | (b[13] >> 4)) + 1;
    self.samples = ((uint64_t)(b[13] & 0x0f) << 32) | (uint64_t)b[14] << 24 | (uint64_t)b[15] << 16 | (uint64_t)b[16] << 8 | b[17];
    self.valid = self.rate > 0;
}

static uint32_t LE32(const unsigned char *b)
{
    return (uint32_t)b[0] | (uint32_t)b[1] << 8 | (uint32_t)b[2] << 16 | (uint32_t)b[3] << 24;
}

static uint32_t BE32(const unsigned char *b)
{
    return (uint32_t)b[0] << 24 | (uint32_t)b[1] << 16 | (uint32_t)b[2] << 8 | b[3];
}

- (void)vorbisComments:(NSData *)block
{
    const unsigned char *b = block.bytes;
    NSUInteger n = block.length, at = 0;
    if (n < 8) {
        return;
    }
    at = 4 + LE32(b);
    if (at + 4 > n) {
        return;
    }
    uint32_t count = LE32(b + at);
    at += 4;
    for (uint32_t i = 0; i < count && at + 4 <= n; i++) {
        uint32_t length = LE32(b + at);
        at += 4;
        if (at + length > n) {
            break;
        }
        NSString *entry = [[NSString alloc] initWithBytes:b + at length:length encoding:NSUTF8StringEncoding];
        at += length;
        NSRange equal = [entry rangeOfString:@"="];
        if (equal.location == NSNotFound) {
            continue;
        }
        NSString *key = [entry substringToIndex:equal.location].uppercaseString;
        if (!self.comments[key]) {          // (the first of a repeated key)
            self.comments[key] = [entry substringFromIndex:equal.location + 1];
        }
    }
}

- (void)pictureBlock:(NSData *)block
{
    const unsigned char *b = block.bytes;
    NSUInteger n = block.length, at = 4;
    if (n < 32) {
        return;
    }
    at += 4 + BE32(b + at);         // its MIME type
    if (at + 4 > n) {
        return;
    }
    at += 4 + BE32(b + at);         // its description
    at += 16;                       // width, height, depth, colours
    if (at + 4 > n) {
        return;
    }
    uint32_t length = BE32(b + at);
    at += 4;
    if (at + length <= n) {
        self.picture = [block subdataWithRange:NSMakeRange(at, length)];
    }
}

@end

#pragma mark - VU levels (as MediaLibrary.kt's Levels: the same JSON)

#define INTERVAL 50
#define FFT_SIZE 1024
#define BANDS 32
#define LOW_HZ 30.0
#define HIGH_HZ 16000.0
#define FLOOR_DB -60.0
#define SPECTRUM_FLOOR_DB -90.0

@interface AGLevels : NSObject
@end

@implementation AGLevels {
    NSMutableData *_rms, *_peak, *_spectrum;
    double _rate;
    int _channels, _perFrame, _counted, _channel, _ringAt;
    double _sums[2], _peaks[2], _mono;
    double _ring[FFT_SIZE], _window[FFT_SIZE], _windowSum, _re[FFT_SIZE], _im[FFT_SIZE], _edges[BANDS + 1];
}

static unsigned char DbByte(double db, double floor_)
{
    if (isnan(db)) {
        return (unsigned char)(-floor_ * 2);
    }
    return (unsigned char)lround(fmin(0.0, fmax(floor_, db)) * -2);
}

- (instancetype)init
{
    if ((self = [super init])) {
        _rms = [NSMutableData data];
        _peak = [NSMutableData data];
        _spectrum = [NSMutableData data];
        _windowSum = 0;
        for (int i = 0; i < FFT_SIZE; i++) {
            _window[i] = 0.5 - 0.5 * cos(2 * M_PI * i / (FFT_SIZE - 1));
            _windowSum += _window[i];
        }
    }
    return self;
}

- (void)configureRate:(double)rate channels:(int)channels
{
    _rate = rate;
    _channels = MAX(1, channels);
    _perFrame = MAX(1, (int)(rate * INTERVAL / 1000));
    for (int i = 0; i <= BANDS; i++) {
        _edges[i] = pow(2.0, log2(LOW_HZ) + (log2(HIGH_HZ) - log2(LOW_HZ)) * i / BANDS);
    }
}

- (NSString *)analyse:(NSURL *)url error:(NSError **)error
{
    AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url options:nil];
    AVAssetTrack *track = [asset tracksWithMediaType:AVMediaTypeAudio].firstObject;
    if (!track) {
        if (error) *error = [NSError errorWithDomain:@"levels" code:1 userInfo:@{NSLocalizedDescriptionKey: @"no audio"}];
        return nil;
    }
    double rate = 44100;
    int channels = 2;
    CMAudioFormatDescriptionRef format = (__bridge CMAudioFormatDescriptionRef)track.formatDescriptions.firstObject;
    const AudioStreamBasicDescription *asbd = format ? CMAudioFormatDescriptionGetStreamBasicDescription(format) : NULL;
    if (asbd) {
        rate = asbd->mSampleRate > 0 ? asbd->mSampleRate : rate;
        channels = asbd->mChannelsPerFrame > 0 ? (int)asbd->mChannelsPerFrame : channels;
    }
    channels = MIN(channels, 2);
    [self configureRate:rate channels:channels];
    AVAssetReader *reader = [AVAssetReader assetReaderWithAsset:asset error:error];
    if (!reader) {
        return nil;
    }
    NSDictionary *settings = @{AVFormatIDKey: @(kAudioFormatLinearPCM), AVLinearPCMBitDepthKey: @32,
                               AVLinearPCMIsFloatKey: @YES, AVLinearPCMIsBigEndianKey: @NO,
                               AVLinearPCMIsNonInterleaved: @NO, AVSampleRateKey: @(rate),
                               AVNumberOfChannelsKey: @(channels)};
    AVAssetReaderTrackOutput *output = [AVAssetReaderTrackOutput assetReaderTrackOutputWithTrack:track outputSettings:settings];
    [reader addOutput:output];
    if (![reader startReading]) {
        if (error) *error = reader.error;
        return nil;
    }
    NSMutableData *buffer = [NSMutableData data];
    CMSampleBufferRef sample;
    while ((sample = [output copyNextSampleBuffer])) {
        CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
        size_t length = block ? CMBlockBufferGetDataLength(block) : 0;
        if (length) {
            buffer.length = length;
            if (CMBlockBufferCopyDataBytes(block, 0, length, buffer.mutableBytes) == kCMBlockBufferNoErr) {
                const float *samples = buffer.bytes;
                size_t count = length / sizeof(float);
                for (size_t i = 0; i < count; i++) {
                    [self sample:samples[i]];
                }
            }
        }
        CFRelease(sample);
    }
    if (reader.status == AVAssetReaderStatusFailed) {
        if (error) *error = reader.error;
        return nil;
    }
    NSDictionary *json = @{@"version": @1, @"interval": @INTERVAL, @"frames": @(_rms.length / 2),
                           @"rms": [_rms base64EncodedStringWithOptions:0], @"peak": [_peak base64EncodedStringWithOptions:0],
                           @"bands": @BANDS, @"low": @(LOW_HZ), @"high": @(HIGH_HZ),
                           @"spectrum": [_spectrum base64EncodedStringWithOptions:0]};
    NSData *data = [NSJSONSerialization dataWithJSONObject:json options:0 error:error];
    return data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
}

// interleaved samples, one at a time
- (void)sample:(double)value
{
    int c = MIN(_channel, 1);
    _sums[c] += value * value;
    _peaks[c] = fmax(_peaks[c], fabs(value));
    _mono += value;
    _channel++;
    if (_channel < _channels) {
        return;
    }
    if (_channels == 1) {       // mono: both meters the same
        _sums[1] += value * value;
        _peaks[1] = fmax(_peaks[1], fabs(value));
    }
    _ring[_ringAt] = _mono / _channels;
    _ringAt = (_ringAt + 1) % FFT_SIZE;
    _mono = 0;
    _channel = 0;
    _counted++;
    if (_counted >= _perFrame) {
        [self frame];
    }
}

- (void)frame
{
    for (int c = 0; c < 2; c++) {
        double meanSquare = _sums[c] / _counted;
        unsigned char r = DbByte(meanSquare > 0 ? 10 * log10(meanSquare) : NAN, FLOOR_DB);
        unsigned char p = DbByte(_peaks[c] > 0 ? 20 * log10(_peaks[c]) : NAN, FLOOR_DB);
        [_rms appendBytes:&r length:1];
        [_peak appendBytes:&p length:1];
        _sums[c] = 0;
        _peaks[c] = 0;
    }
    _counted = 0;
    for (int i = 0; i < FFT_SIZE; i++) {
        _re[i] = _ring[(_ringAt + i) % FFT_SIZE] * _window[i];
        _im[i] = 0;
    }
    [self fft];
    double width = _rate / 2.0 / (FFT_SIZE / 2);
    double magnitudes[FFT_SIZE / 2];
    for (int i = 0; i < FFT_SIZE / 2; i++) {
        double amplitude = 2 * sqrt(_re[i] * _re[i] + _im[i] * _im[i]) / _windowSum;
        magnitudes[i] = amplitude > 0 ? 20 * log10(amplitude) : SPECTRUM_FLOOR_DB;
    }
    for (int band = 0; band < BANDS; band++) {
        double i0 = _edges[band] / width, i1 = _edges[band + 1] / width, db;
        if (i1 - i0 < 1) {
            double centre = fmin(FFT_SIZE / 2 - 1.001, fmax(0.0, (i0 + i1) / 2 - 0.5));
            int below = (int)floor(centre);
            db = magnitudes[below] + (magnitudes[below + 1] - magnitudes[below]) * (centre - below);
        } else {
            db = SPECTRUM_FLOOR_DB;
            for (int i = (int)i0; i < MIN(FFT_SIZE / 2, (int)ceil(i1)); i++) {
                db = fmax(db, magnitudes[i]);
            }
        }
        unsigned char s = DbByte(db, SPECTRUM_FLOOR_DB);
        [_spectrum appendBytes:&s length:1];
    }
}

// in place, radix 2
- (void)fft
{
    int j = 0;
    for (int i = 1; i < FFT_SIZE; i++) {
        int bit = FFT_SIZE >> 1;
        while (j & bit) {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if (i < j) {
            double t = _re[i]; _re[i] = _re[j]; _re[j] = t;
            t = _im[i]; _im[i] = _im[j]; _im[j] = t;
        }
    }
    for (int length = 2; length <= FFT_SIZE; length <<= 1) {
        double angle = -2 * M_PI / length, wr = cos(angle), wi = sin(angle);
        for (int start = 0; start < FFT_SIZE; start += length) {
            double cr = 1, ci = 0;
            for (int k = 0; k < length / 2; k++) {
                int a = start + k, b = a + length / 2;
                double tr = _re[b] * cr - _im[b] * ci, ti = _re[b] * ci + _im[b] * cr;
                _re[b] = _re[a] - tr;
                _im[b] = _im[a] - ti;
                _re[a] += tr;
                _im[a] += ti;
                double next = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = next;
            }
        }
    }
}

@end

#pragma mark - The module

@interface AGMediaLibrary : NSObject <RCTBridgeModule, UIDocumentPickerDelegate>
@end

@implementation AGMediaLibrary {
    dispatch_queue_t _worker, _analyser;
    NSURL *_folder;                                     // the picked folder, being accessed
    RCTPromiseResolveBlock _picked;
    NSMutableDictionary<NSString *, NSDictionary *> *_kept;     // "<source>:<path>" -> {size, time, row}
}

RCT_EXPORT_MODULE(MediaLibrary)

+ (BOOL)requiresMainQueueSetup
{
    return NO;
}

- (instancetype)init
{
    if ((self = [super init])) {
        _worker = dispatch_queue_create("com.agprojects.cutemusic.media", DISPATCH_QUEUE_SERIAL);
        _analyser = dispatch_queue_create("com.agprojects.cutemusic.levels", DISPATCH_QUEUE_SERIAL);
        // the app's own folder: there in Files from the first start
        [NSFileManager.defaultManager createDirectoryAtURL:[self documents] withIntermediateDirectories:YES attributes:nil error:nil];
    }
    return self;
}

- (dispatch_queue_t)methodQueue
{
    return _worker;
}

- (NSURL *)documents
{
    return [NSFileManager.defaultManager URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject;
}

// The picked folder, accessed (from the bookmark kept), or nil
- (NSURL *)folder
{
    if (_folder) {
        return _folder;
    }
    NSData *bookmark = [NSUserDefaults.standardUserDefaults dataForKey:BOOKMARK];
    if (!bookmark) {
        return nil;
    }
    BOOL stale = NO;
    NSURL *url = [NSURL URLByResolvingBookmarkData:bookmark options:0 relativeToURL:nil bookmarkDataIsStale:&stale error:nil];
    if (!url || ![url startAccessingSecurityScopedResource]) {
        return nil;
    }
    if (stale) {
        NSData *fresh = [url bookmarkDataWithOptions:0 includingResourceValuesForKeys:nil relativeToURL:nil error:nil];
        if (fresh) {
            [NSUserDefaults.standardUserDefaults setObject:fresh forKey:BOOKMARK];
        }
    }
    _folder = url;
    return url;
}

static NSString *AuthorizationName(MPMediaLibraryAuthorizationStatus status)
{
    switch (status) {
        case MPMediaLibraryAuthorizationStatusAuthorized: return @"authorized";
        case MPMediaLibraryAuthorizationStatusDenied: return @"denied";
        case MPMediaLibraryAuthorizationStatusRestricted: return @"restricted";
        default: return @"notDetermined";
    }
}

// The Music app's songs: may they be read ("authorized", "denied", "restricted", "notDetermined"); ask: asked now
RCT_EXPORT_METHOD(authorization:(BOOL)ask resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    MPMediaLibraryAuthorizationStatus status = MPMediaLibrary.authorizationStatus;
    if (status == MPMediaLibraryAuthorizationStatusNotDetermined && ask) {
        [MPMediaLibrary requestAuthorization:^(MPMediaLibraryAuthorizationStatus answer) {
            resolve(AuthorizationName(answer));
        }];
        return;
    }
    resolve(AuthorizationName(status));
}

// Every track of the three sources: {id, albumId, url, source, path, title, artist, albumartist, album, genre, year,
// track, disc, duration, modified}. folder: "skip:music,folder" leaves those sources unread (turned off in Libraries)
RCT_EXPORT_METHOD(tracks:(NSString *)folder resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    @try {
        NSSet *skip = [folder hasPrefix:@"skip:"]
            ? [NSSet setWithArray:[[folder substringFromIndex:5] componentsSeparatedByString:@","]] : [NSSet set];
        NSMutableArray *rows = [NSMutableArray array];
        if (![skip containsObject:@"music"]) {
            [rows addObjectsFromArray:[self musicRows]];
        }
        [self loadKept];
        NSMutableSet *seen = [NSMutableSet set];
        // the app's folder; the Recorder's recordings in it (Recordings/) read always, whatever the folder's switch:
        // a source of their own ("recordings"), shown with any of this device's sources (local.ts)
        NSArray *documentRows = [skip containsObject:@"files"] ? nil
            : [self fileRowsIn:[self documents] source:@"files" prefix:@"f:" seen:seen];
        NSMutableArray *recordings = [NSMutableArray array];
        for (NSDictionary *row in documentRows) {
            if ([row[@"path"] hasPrefix:@"Recordings/"]) {
                NSMutableDictionary *recording = [row mutableCopy];
                recording[@"source"] = @"recordings";
                [recordings addObject:recording];
            } else {
                [rows addObject:row];
            }
        }
        if (!documentRows) {
            NSURL *folder = [[self documents] URLByAppendingPathComponent:@"Recordings" isDirectory:YES];
            for (NSDictionary *row in [self fileRowsIn:folder source:@"recordings" prefix:@"f:Recordings/" seen:seen]) {
                NSMutableDictionary *recording = [row mutableCopy];
                recording[@"path"] = [@"Recordings/" stringByAppendingString:row[@"path"]];
                [recordings addObject:recording];
            }
        }
        [rows addObjectsFromArray:recordings];
        NSURL *picked = [skip containsObject:@"folder"] ? nil : [self folder];
        if (picked) {
            [rows addObjectsFromArray:[self fileRowsIn:picked source:@"folder" prefix:@"p:" seen:seen]];
        }
        for (NSString *key in _kept.allKeys) {      // (gone since; a source skipped: its rows kept for later)
            NSString *source = [key componentsSeparatedByString:@":"].firstObject;
            if (![seen containsObject:key] && ![skip containsObject:source]) {
                [_kept removeObjectForKey:key];
            }
        }
        [self saveKept];
        resolve(rows);
    } @catch (NSException *e) {
        reject(@"tracks", e.reason, nil);
    }
}

- (NSArray *)musicRows
{
    if (MPMediaLibrary.authorizationStatus != MPMediaLibraryAuthorizationStatusAuthorized) {
        return @[];
    }
    NSMutableArray *rows = [NSMutableArray array];
    for (MPMediaItem *item in MPMediaQuery.songsQuery.items) {
        NSURL *url = item.assetURL;
        if (!url || item.hasProtectedAsset || item.isCloudItem) {      // (Apple Music, iCloud only, DRM: not ours to play)
            continue;
        }
        NSString *artist = item.albumArtist.length ? item.albumArtist : item.artist;
        NSString *extension = url.pathExtension.length ? url.pathExtension : @"m4a";
        NSString *name = item.albumTrackNumber > 0
            ? [NSString stringWithFormat:@"%02lu %@.%@", (unsigned long)item.albumTrackNumber, Clean(item.title), extension]
            : [NSString stringWithFormat:@"%@.%@", Clean(item.title.length ? item.title : @"Untitled"), extension];
        NSString *path = [NSString stringWithFormat:@"%@/%@/%@", Clean(artist.length ? artist : @"Unknown artist"),
                          Clean(item.albumTitle.length ? item.albumTitle : @"Unknown album"), name];
        NSDateComponents *date = item.releaseDate ? [NSCalendar.currentCalendar components:NSCalendarUnitYear fromDate:item.releaseDate] : nil;
        [rows addObject:@{
            @"id": [NSString stringWithFormat:@"m:%llu", item.persistentID],
            @"albumId": [NSString stringWithFormat:@"a:%llu", item.albumPersistentID],
            @"url": url.absoluteString,
            @"source": @"music",
            @"path": path,
            @"title": item.title ?: @"",
            @"artist": item.artist ?: @"",
            @"albumartist": item.albumArtist ?: @"",
            @"album": item.albumTitle ?: @"",
            @"genre": item.genre ?: @"",
            @"year": @(date ? date.year : 0),
            @"track": @(item.albumTrackNumber),
            @"disc": @(item.discNumber),
            @"duration": @(item.playbackDuration),
            @"modified": @(item.dateAdded ? (long long)item.dateAdded.timeIntervalSince1970 : 0),
        }];
    }
    return rows;
}

- (NSString *)keptPath
{
    return [CacheDirectory(@"local") stringByAppendingPathComponent:@"rows.json"];
}

- (void)loadKept
{
    if (_kept) {
        return;
    }
    NSData *data = [NSData dataWithContentsOfFile:[self keptPath]];
    NSDictionary *read = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    _kept = [read isKindOfClass:NSDictionary.class] ? [read mutableCopy] : [NSMutableDictionary dictionary];
}

- (void)saveKept
{
    NSData *data = [NSJSONSerialization dataWithJSONObject:_kept options:0 error:nil];
    [data writeToFile:[self keptPath] atomically:YES];
}

- (NSArray *)fileRowsIn:(NSURL *)root source:(NSString *)source prefix:(NSString *)prefix seen:(NSMutableSet *)seen
{
    NSMutableArray *rows = [NSMutableArray array];
    NSArray *keys = @[NSURLIsRegularFileKey, NSURLFileSizeKey, NSURLContentModificationDateKey];
    NSDirectoryEnumerator *walk = [NSFileManager.defaultManager enumeratorAtURL:root includingPropertiesForKeys:keys
        options:NSDirectoryEnumerationSkipsHiddenFiles | NSDirectoryEnumerationSkipsPackageDescendants errorHandler:nil];
    NSString *base = root.URLByStandardizingPath.path;
    for (NSURL *url in walk) {
        if (![AudioExtensions() containsObject:url.pathExtension.lowercaseString]) {
            continue;
        }
        NSDictionary *values = [url resourceValuesForKeys:keys error:nil];
        if (![values[NSURLIsRegularFileKey] boolValue]) {
            continue;
        }
        NSString *full = url.URLByStandardizingPath.path;
        if (![full hasPrefix:base]) {
            continue;
        }
        NSString *path = [full substringFromIndex:base.length];
        while ([path hasPrefix:@"/"]) {
            path = [path substringFromIndex:1];
        }
        NSNumber *size = values[NSURLFileSizeKey] ?: @0;
        NSNumber *time = @((long long)[(NSDate *)values[NSURLContentModificationDateKey] timeIntervalSince1970]);
        NSString *key = [NSString stringWithFormat:@"%@:%@", source, path];
        [seen addObject:key];
        NSDictionary *kept = _kept[key];
        NSDictionary *row;
        if ([kept[@"size"] isEqual:size] && [kept[@"time"] isEqual:time] && kept[@"row"]) {
            row = kept[@"row"];
        } else {
            row = [self tagsOf:url path:path];
            _kept[key] = @{@"size": size, @"time": time, @"row": row};
        }
        NSMutableDictionary *entry = [row mutableCopy];
        NSString *identifier = [prefix stringByAppendingString:path];
        entry[@"id"] = identifier;
        entry[@"albumId"] = @"";
        entry[@"url"] = url.absoluteString;
        entry[@"source"] = source;
        entry[@"path"] = path;
        entry[@"modified"] = time;
        [rows addObject:entry];
    }
    return rows;
}

// A file's tags (the folders' names when it has none)
- (NSDictionary *)tagsOf:(NSURL *)url path:(NSString *)path
{
    NSMutableDictionary *tags = [@{@"title": @"", @"artist": @"", @"albumartist": @"", @"album": @"", @"genre": @"",
                                   @"year": @0, @"track": @0, @"disc": @0, @"duration": @0} mutableCopy];
    if ([url.pathExtension.lowercaseString isEqualToString:@"flac"]) {
        AGFlac *flac = [AGFlac read:url pictures:NO];
        NSDictionary *c = flac.comments;
        tags[@"title"] = c[@"TITLE"] ?: @"";
        tags[@"artist"] = c[@"ARTIST"] ?: @"";
        tags[@"albumartist"] = c[@"ALBUMARTIST"] ?: c[@"ALBUM ARTIST"] ?: @"";
        tags[@"album"] = c[@"ALBUM"] ?: @"";
        tags[@"genre"] = c[@"GENRE"] ?: @"";
        tags[@"year"] = @(Year(c[@"DATE"] ?: c[@"YEAR"]));
        tags[@"track"] = @(LeadingNumber(c[@"TRACKNUMBER"]));
        tags[@"disc"] = @(LeadingNumber(c[@"DISCNUMBER"]));
        tags[@"duration"] = @(flac.rate > 0 ? (double)flac.samples / flac.rate : 0);
    } else {
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url options:nil];
        tags[@"duration"] = @(fmax(0, CMTimeGetSeconds(asset.duration)));
        for (AVMetadataItem *item in asset.metadata) {
            NSString *identifier = item.identifier, *common = item.commonKey, *text = item.stringValue;
            if ([common isEqualToString:AVMetadataCommonKeyTitle] && text.length) {
                tags[@"title"] = text;
            } else if ([common isEqualToString:AVMetadataCommonKeyArtist] && text.length) {
                tags[@"artist"] = text;
            } else if ([common isEqualToString:AVMetadataCommonKeyAlbumName] && text.length) {
                tags[@"album"] = text;
            } else if ([identifier isEqualToString:AVMetadataIdentifierID3MetadataBand] ||
                       [identifier isEqualToString:AVMetadataIdentifieriTunesMetadataAlbumArtist]) {
                tags[@"albumartist"] = text ?: @"";
            } else if ([identifier isEqualToString:AVMetadataIdentifierID3MetadataContentType] ||
                       [identifier isEqualToString:AVMetadataIdentifieriTunesMetadataUserGenre]) {
                tags[@"genre"] = Genre(text);
            } else if ([identifier isEqualToString:AVMetadataIdentifierID3MetadataYear] ||
                       [identifier isEqualToString:AVMetadataIdentifierID3MetadataRecordingTime] ||
                       [identifier isEqualToString:AVMetadataIdentifieriTunesMetadataReleaseDate] ||
                       ([common isEqualToString:AVMetadataCommonKeyCreationDate] && ![tags[@"year"] intValue])) {
                int year = Year(text);
                if (year) {
                    tags[@"year"] = @(year);
                }
            } else if ([identifier isEqualToString:AVMetadataIdentifierID3MetadataTrackNumber]) {
                tags[@"track"] = @(LeadingNumber(text));
            } else if ([identifier isEqualToString:AVMetadataIdentifieriTunesMetadataTrackNumber]) {
                tags[@"track"] = @(ITunesNumber(item.value));
            } else if ([identifier isEqualToString:AVMetadataIdentifierID3MetadataPartOfASet]) {
                tags[@"disc"] = @(LeadingNumber(text));
            } else if ([identifier isEqualToString:AVMetadataIdentifieriTunesMetadataDiscNumber]) {
                tags[@"disc"] = @(ITunesNumber(item.value));
            }
        }
    }
    // none: from where it is (Artist/Album/song)
    NSArray *parts = path.pathComponents;
    if (![tags[@"title"] length]) {
        tags[@"title"] = path.lastPathComponent.stringByDeletingPathExtension;
    }
    if (![tags[@"album"] length] && parts.count >= 2) {
        tags[@"album"] = parts[parts.count - 2];
    }
    if (![tags[@"artist"] length] && parts.count >= 3) {
        tags[@"artist"] = parts[parts.count - 3];
    }
    return tags;
}

// The file or the Music app's song of an id
- (NSURL *)urlOf:(NSString *)identifier
{
    if ([identifier hasPrefix:@"m:"]) {
        return [self itemOf:identifier].assetURL;
    }
    if ([identifier hasPrefix:@"f:"]) {
        return [[self documents] URLByAppendingPathComponent:[identifier substringFromIndex:2]];
    }
    if ([identifier hasPrefix:@"p:"]) {
        return [[self folder] URLByAppendingPathComponent:[identifier substringFromIndex:2]];
    }
    return nil;
}

- (MPMediaItem *)itemOf:(NSString *)identifier
{
    if (![identifier hasPrefix:@"m:"] || MPMediaLibrary.authorizationStatus != MPMediaLibraryAuthorizationStatusAuthorized) {
        return nil;
    }
    unsigned long long persistent = strtoull([identifier substringFromIndex:2].UTF8String, NULL, 10);
    MPMediaQuery *query = [MPMediaQuery new];
    [query addFilterPredicate:[MPMediaPropertyPredicate predicateWithValue:@(persistent) forProperty:MPMediaItemPropertyPersistentID]];
    return query.items.firstObject;
}

static UIImage *Scaled(UIImage *image, CGFloat side)
{
    if (!image) {
        return nil;
    }
    CGFloat scale = fmin(1.0, side / fmax(image.size.width, image.size.height));
    CGSize size = CGSizeMake(round(image.size.width * scale), round(image.size.height * scale));
    UIGraphicsImageRendererFormat *format = [UIGraphicsImageRendererFormat defaultFormat];
    format.scale = 1;
    return [[[UIGraphicsImageRenderer alloc] initWithSize:size format:format] imageWithActions:^(UIGraphicsImageRendererContext *context) {
        [image drawInRect:CGRectMake(0, 0, size.width, size.height)];
    }];
}

// A song's cover as a file:// URI (kept a size in the cache, an album's shared), or null
RCT_EXPORT_METHOD(cover:(NSString *)identifier albumId:(NSString *)albumId size:(double)size
                  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    @try {
        identifier = [NSString stringWithFormat:@"%@", identifier];
        albumId = [albumId isKindOfClass:NSString.class] ? albumId : @"";
        int side = MAX(64, MIN(1024, (int)lround(size)));
        NSString *key = albumId.length ? albumId : identifier;
        NSString *file = [CacheDirectory(@"covers") stringByAppendingPathComponent:
                          [NSString stringWithFormat:@"%@-%d.jpg", SHA1(key), side]];
        NSDictionary *attributes = [NSFileManager.defaultManager attributesOfItemAtPath:file error:nil];
        if (attributes) {
            resolve(attributes.fileSize > 0 ? [NSURL fileURLWithPath:file].absoluteString : (id)[NSNull null]);
            return;
        }
        UIImage *image = nil;
        if ([identifier hasPrefix:@"m:"]) {
            image = [[self itemOf:identifier].artwork imageWithSize:CGSizeMake(side, side)];
        } else {
            NSURL *url = [self urlOf:identifier];
            NSData *data = nil;
            if ([url.pathExtension.lowercaseString isEqualToString:@"flac"]) {
                data = [AGFlac read:url pictures:YES].picture;
            } else if (url) {
                for (AVMetadataItem *item in [AVURLAsset URLAssetWithURL:url options:nil].commonMetadata) {
                    if ([item.commonKey isEqualToString:AVMetadataCommonKeyArtwork] && item.dataValue) {
                        data = item.dataValue;
                        break;
                    }
                }
            }
            if (!data && url) {         // an image next to it (cover.jpg, folder.jpg, front.png...)
                NSURL *folder = url.URLByDeletingLastPathComponent;
                for (NSString *name in @[@"cover.jpg", @"Cover.jpg", @"folder.jpg", @"Folder.jpg", @"front.jpg", @"cover.png", @"folder.png"]) {
                    data = [NSData dataWithContentsOfURL:[folder URLByAppendingPathComponent:name]];
                    if (data) {
                        break;
                    }
                }
            }
            image = data ? [UIImage imageWithData:data] : nil;
        }
        UIImage *scaled = Scaled(image, side);
        NSData *jpeg = scaled ? UIImageJPEGRepresentation(scaled, 0.88) : [NSData data];
        [jpeg writeToFile:file atomically:YES];         // (none: an empty file, not looked for again)
        resolve(jpeg.length ? [NSURL fileURLWithPath:file].absoluteString : (id)[NSNull null]);
    } @catch (NSException *e) {
        resolve([NSNull null]);
    }
}

// A song's lyrics: <file>.lrc or <file>.txt next to it, else in its tags (the Music app's: its own), else null
RCT_EXPORT_METHOD(lyrics:(NSString *)identifier resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    @try {
        identifier = [NSString stringWithFormat:@"%@", identifier];
        if ([identifier hasPrefix:@"m:"]) {
            NSString *lyrics = [self itemOf:identifier].lyrics;
            resolve(lyrics.length ? lyrics : (id)[NSNull null]);
            return;
        }
        NSURL *url = [self urlOf:identifier];
        if (!url) {
            resolve([NSNull null]);
            return;
        }
        NSURL *base = url.URLByDeletingPathExtension;
        for (NSString *extension in @[@"lrc", @"LRC", @"txt"]) {
            NSString *text = [NSString stringWithContentsOfURL:[base URLByAppendingPathExtension:extension]
                                                      encoding:NSUTF8StringEncoding error:nil];
            if (text.length) {
                resolve(text);
                return;
            }
        }
        if ([url.pathExtension.lowercaseString isEqualToString:@"flac"]) {
            NSDictionary *c = [AGFlac read:url pictures:NO].comments;
            NSString *text = c[@"LYRICS"] ?: c[@"UNSYNCEDLYRICS"];
            resolve(text.length ? text : (id)[NSNull null]);
            return;
        }
        for (AVMetadataItem *item in [AVURLAsset URLAssetWithURL:url options:nil].metadata) {
            if ([item.identifier isEqualToString:AVMetadataIdentifierID3MetadataUnsynchronizedLyric] ||
                [item.identifier isEqualToString:AVMetadataIdentifieriTunesMetadataLyrics]) {
                if (item.stringValue.length) {
                    resolve(item.stringValue);
                    return;
                }
            }
        }
        resolve([NSNull null]);
    } @catch (NSException *e) {
        resolve([NSNull null]);
    }
}

// A song's levels (JSON, as GET /levels): worked out once, then from the cache
RCT_EXPORT_METHOD(levels:(NSString *)identifier modified:(double)modified
                  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    identifier = [NSString stringWithFormat:@"%@", identifier];
    NSURL *url = [self urlOf:identifier];       // (here: the bookmark and the Music app's query on the worker)
    dispatch_async(_analyser, ^{
        NSString *file = [CacheDirectory(@"levels") stringByAppendingPathComponent:
                          [NSString stringWithFormat:@"%@-%lld.json", SHA1(identifier), (long long)modified]];
        NSString *kept = [NSString stringWithContentsOfFile:file encoding:NSUTF8StringEncoding error:nil];
        if (kept.length) {
            resolve(kept);
            return;
        }
        if (!url) {
            reject(@"levels", @"not found", nil);
            return;
        }
        NSError *error = nil;
        NSString *json = [[AGLevels new] analyse:url error:&error];
        if (!json) {
            reject(@"levels", error.localizedDescription ?: @"cannot be read", error);
            return;
        }
        [json writeToFile:file atomically:YES encoding:NSUTF8StringEncoding error:nil];
        resolve(json);
    });
}

static NSString *CodecName(AudioFormatID format)
{
    switch (format) {
        case kAudioFormatMPEGLayer3: return @"MP3";
        case kAudioFormatMPEG4AAC: case kAudioFormatMPEG4AAC_HE: case kAudioFormatMPEG4AAC_HE_V2:
        case kAudioFormatMPEG4AAC_LD: case kAudioFormatMPEG4AAC_ELD: return @"AAC";
        case kAudioFormatAppleLossless: return @"ALAC";
        case kAudioFormatFLAC: return @"FLAC";
        case kAudioFormatLinearPCM: return @"PCM";
        case kAudioFormatOpus: return @"Opus";
        case kAudioFormatAC3: return @"AC-3";
        case kAudioFormatEnhancedAC3: return @"E-AC-3";
        default: return @"";
    }
}

// A file's technical data, as GET /fileinfo: {codec, rate, bits, channels, bitrate, size}, 0 for what is not known;
// null when it cannot be read. url: file://... or ipod-library://... (the Music app's)
RCT_EXPORT_METHOD(info:(NSString *)text resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    @try {
        NSURL *url = [NSURL URLWithString:text];
        if (!url) {
            resolve([NSNull null]);
            return;
        }
        long long size = url.isFileURL ? (long long)[[NSFileManager.defaultManager attributesOfItemAtPath:url.path error:nil] fileSize] : 0;
        if ([url.pathExtension.lowercaseString isEqualToString:@"flac"] && url.isFileURL) {
            AGFlac *flac = [AGFlac read:url pictures:NO];
            if (flac.valid) {
                double seconds = (double)flac.samples / flac.rate;
                resolve(@{@"codec": @"FLAC", @"rate": @(flac.rate), @"bits": @(flac.bits), @"channels": @(flac.channels),
                          @"bitrate": @(seconds > 0 ? (long long)(size * 8 / seconds) : 0), @"size": @(size)});
                return;
            }
        }
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url options:nil];
        AVAssetTrack *track = [asset tracksWithMediaType:AVMediaTypeAudio].firstObject;
        CMAudioFormatDescriptionRef format = track ? (__bridge CMAudioFormatDescriptionRef)track.formatDescriptions.firstObject : NULL;
        const AudioStreamBasicDescription *asbd = format ? CMAudioFormatDescriptionGetStreamBasicDescription(format) : NULL;
        if (!asbd) {
            resolve([NSNull null]);
            return;
        }
        int bits = (int)asbd->mBitsPerChannel;
        if (asbd->mFormatID == kAudioFormatAppleLossless) {
            switch (asbd->mFormatFlags) {
                case kAppleLosslessFormatFlag_16BitSourceData: bits = 16; break;
                case kAppleLosslessFormatFlag_20BitSourceData: bits = 20; break;
                case kAppleLosslessFormatFlag_24BitSourceData: bits = 24; break;
                case kAppleLosslessFormatFlag_32BitSourceData: bits = 32; break;
            }
        }
        long long bitrate = (long long)track.estimatedDataRate;
        double seconds = CMTimeGetSeconds(asset.duration);
        if (bitrate == 0 && size > 0 && seconds > 0) {
            bitrate = (long long)(size * 8 / seconds);
        }
        if (size == 0 && bitrate > 0 && seconds > 0) {      // (the Music app's: no file of ours to measure)
            size = (long long)(bitrate * seconds / 8);
        }
        resolve(@{@"codec": CodecName(asbd->mFormatID), @"rate": @((int)asbd->mSampleRate), @"bits": @(bits),
                  @"channels": @((int)asbd->mChannelsPerFrame), @"bitrate": @(bitrate), @"size": @(size)});
    } @catch (NSException *e) {
        resolve([NSNull null]);
    }
}

// The picked folder's name, or null
RCT_EXPORT_METHOD(folderName:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    NSURL *folder = [self folder];
    resolve(folder ? folder.lastPathComponent : (id)[NSNull null]);
}

// A folder picked in Files (kept: its bookmark): its name, or null when cancelled
RCT_EXPORT_METHOD(pickFolder:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self->_picked) {
            self->_picked([NSNull null]);
        }
        self->_picked = resolve;
        UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:@[UTTypeFolder]];
        picker.delegate = self;
        picker.allowsMultipleSelection = NO;
        [RCTPresentedViewController() presentViewController:picker animated:YES completion:nil];
    });
}

- (void)documentPicker:(UIDocumentPickerViewController *)controller didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls
{
    NSURL *url = urls.firstObject;
    RCTPromiseResolveBlock resolve = _picked;
    _picked = nil;
    dispatch_async(_worker, ^{
        if (!url || ![url startAccessingSecurityScopedResource]) {
            if (resolve) resolve([NSNull null]);
            return;
        }
        NSData *bookmark = [url bookmarkDataWithOptions:0 includingResourceValuesForKeys:nil relativeToURL:nil error:nil];
        if (!bookmark) {
            [url stopAccessingSecurityScopedResource];
            if (resolve) resolve([NSNull null]);
            return;
        }
        [self->_folder stopAccessingSecurityScopedResource];
        [NSUserDefaults.standardUserDefaults setObject:bookmark forKey:BOOKMARK];
        self->_folder = url;
        if (resolve) resolve(url.lastPathComponent);
    });
}

- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)controller
{
    if (_picked) {
        _picked([NSNull null]);
        _picked = nil;
    }
}

// The picked folder forgotten
RCT_EXPORT_METHOD(forgetFolder:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    [_folder stopAccessingSecurityScopedResource];
    _folder = nil;
    [NSUserDefaults.standardUserDefaults removeObjectForKey:BOOKMARK];
    resolve(@YES);
}

@end
