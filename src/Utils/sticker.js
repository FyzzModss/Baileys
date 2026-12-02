import { Boom } from '@hapi/boom';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';

const runFfmpeg = (input, args) => new Promise((resolve, reject) => {
    if (!Buffer.isBuffer(input) || input.length === 0) {
        reject(new Boom('FFmpeg input must be a non-empty Buffer', { statusCode: 400 }));
        return;
    }

    const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';
    const childProcess = spawn(ffmpegPath, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        ...args,
        'pipe:1'
    ], {
        stdio: ['pipe', 'pipe', 'pipe']
    });

    const output = [];
    const errors = [];

    childProcess.stdout.on('data', chunk => output.push(chunk));
    childProcess.stderr.on('data', chunk => errors.push(chunk));
    childProcess.once('error', error => {
        reject(new Boom(`FFmpeg failed to start: ${error.message}`, {
            statusCode: 500,
            data: error
        }));
    });
    childProcess.once('close', code => {
        if (code !== 0) {
            reject(new Boom(`FFmpeg exited with code ${code}: ${Buffer.concat(errors).toString('utf8').slice(0, 500)}`, {
                statusCode: 500
            }));
            return;
        }

        resolve(Buffer.concat(output));
    });

    childProcess.stdin.on('error', error => {
        if (error.code !== 'EPIPE') {
            reject(new Boom(`FFmpeg input failed: ${error.message}`, {
                statusCode: 500,
                data: error
            }));
        }
    });
    childProcess.stdin.end(input);
});

export const isLikelyVideoBuffer = buffer => {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
        return false;
    }

    const header = buffer.subarray(0, 16).toString('ascii');
    if (header.startsWith('RIFF') && /AVI|WEBM/.test(header)) {
        return true;
    }

    if (buffer.subarray(0, 4).toString('hex') === '1a45dfa3') {
        return true;
    }

    const fileType = buffer.toString('ascii', 4, 12);
    return buffer.toString('ascii', 0, 4) === 'ftyp' || /^(?:ftyp)/.test(fileType)
        ? /mp4|isom|M4V|M4A|qt\s|avc|3gp/i.test(fileType)
        : false;
};

export const convertToWebp = async (buffer, { animated = false, quality = 60 } = {}) => {
    const scalePad = "scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000";
    const args = animated
        ? [
            '-vf', `${scalePad},fps=15`,
            '-loop', '0',
            '-preset', 'default',
            '-an',
            '-vsync', '0',
            '-vcodec', 'libwebp',
            '-q:v', String(quality),
            '-f', 'webp'
        ]
        : [
            '-vf', scalePad,
            '-vframes', '1',
            '-vcodec', 'libwebp',
            '-q:v', String(quality),
            '-f', 'webp'
        ];

    return runFfmpeg(buffer, args);
};

const readChunks = buffer => {
    const chunks = [];
    let offset = 12;

    while (offset + 8 <= buffer.length) {
        const fourCC = buffer.toString('ascii', offset, offset + 4);
        const size = buffer.readUInt32LE(offset + 4);
        const dataStart = offset + 8;
        const dataEnd = dataStart + size;

        if (dataEnd > buffer.length) {
            throw new Boom('Invalid WebP chunk length', { statusCode: 400 });
        }

        chunks.push({
            fourCC,
            data: buffer.subarray(dataStart, dataEnd)
        });
        offset = dataEnd + (size % 2);
    }

    return chunks;
};

const buildChunk = (fourCC, data) => {
    const header = Buffer.alloc(8);
    header.write(fourCC, 0, 4, 'ascii');
    header.writeUInt32LE(data.length, 4);

    const padding = data.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
    return Buffer.concat([header, data, padding]);
};

const buildExifChunkData = metadata => {
    const header = Buffer.from([
        0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);
    const payload = Buffer.from(JSON.stringify(metadata), 'utf8');
    header.writeUInt32LE(payload.length, 14);
    return Buffer.concat([header, payload]);
};

export const writeExifToWebp = (webpBuffer, {
    packId,
    packName = '',
    publisher = '',
    emojis = [],
    isAvatar = false
} = {}) => {
    if (!Buffer.isBuffer(webpBuffer)
        || webpBuffer.toString('ascii', 0, 4) !== 'RIFF'
        || webpBuffer.toString('ascii', 8, 12) !== 'WEBP') {
        throw new Boom('writeExifToWebp: not a valid WebP buffer', { statusCode: 400 });
    }

    const chunks = readChunks(webpBuffer);
    const exifData = buildExifChunkData({
        'sticker-pack-id': packId || randomUUID(),
        'sticker-pack-name': packName,
        'sticker-pack-publisher': publisher,
        emojis: emojis.length ? emojis : ['🤖'],
        'is-avatar-sticker': isAvatar ? 1 : 0
    });

    let vp8x = chunks.find(chunk => chunk.fourCC === 'VP8X');
    const otherChunks = chunks.filter(chunk => chunk.fourCC !== 'VP8X' && chunk.fourCC !== 'EXIF');

    if (!vp8x) {
        const imageChunk = otherChunks.find(chunk => chunk.fourCC === 'VP8 ' || chunk.fourCC === 'VP8L');
        if (!imageChunk) {
            throw new Boom('writeExifToWebp: no VP8/VP8L image data found', { statusCode: 400 });
        }

        let width;
        let height;
        if (imageChunk.fourCC === 'VP8 ') {
            width = imageChunk.data.readUInt16LE(6) & 0x3fff;
            height = imageChunk.data.readUInt16LE(8) & 0x3fff;
        }
        else {
            const data = imageChunk.data;
            width = 1 + (((data[2] & 0x3f) << 8) | data[1]);
            height = 1 + (((data[4] & 0x0f) << 10) | (data[3] << 2) | ((data[2] & 0xc0) >> 6));
        }

        const flags = Buffer.from([0x08, 0, 0, 0]);
        const dimensions = Buffer.alloc(6);
        dimensions.writeUIntLE(width - 1, 0, 3);
        dimensions.writeUIntLE(height - 1, 3, 3);
        vp8x = { fourCC: 'VP8X', data: Buffer.concat([flags, dimensions]) };
    }
    else {
        vp8x = {
            fourCC: 'VP8X',
            data: Buffer.concat([Buffer.from([vp8x.data[0] | 0x08]), vp8x.data.subarray(1)])
        };
    }

    const payload = Buffer.concat([
        ...[vp8x, ...otherChunks, { fourCC: 'EXIF', data: exifData }].map(chunk => buildChunk(chunk.fourCC, chunk.data))
    ]);
    const output = Buffer.alloc(12 + payload.length);
    output.write('RIFF', 0, 4, 'ascii');
    output.writeUInt32LE(4 + payload.length, 4);
    output.write('WEBP', 8, 4, 'ascii');
    payload.copy(output, 12);

    return output;
};

export const makeSticker = async (buffer, {
    pack = '',
    author = '',
    emojis = [],
    isPrivate = false,
    animated = false,
    quality = 60
} = {}) => {
    const shouldAnimate = animated || isLikelyVideoBuffer(buffer);
    const webp = await convertToWebp(buffer, { animated: shouldAnimate, quality });

    return writeExifToWebp(webp, {
        packName: pack,
        publisher: author,
        emojis,
        isAvatar: isPrivate
    });
};
