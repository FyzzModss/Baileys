import { Boom } from '@hapi/boom';
import { spawn } from 'child_process';

const runFfmpeg = (input, args) => new Promise((resolve, reject) => {
    if (!Buffer.isBuffer(input) || input.length === 0) {
        reject(new Boom('Audio input must be a non-empty Buffer', { statusCode: 400 }));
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

export const isOggOpus = buffer => Buffer.isBuffer(buffer)
    && buffer.length > 4
    && buffer.toString('ascii', 0, 4) === 'OggS'
    && buffer.includes(Buffer.from('OpusHead'));

export const convertToOggOpus = async buffer => {
    if (isOggOpus(buffer)) {
        return buffer;
    }

    return runFfmpeg(buffer, [
        '-vn',
        '-c:a', 'libopus',
        '-b:a', '64k',
        '-f', 'ogg'
    ]);
};
