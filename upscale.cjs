const fs = require('fs');
const path = require('path');
const { createRequire } = require('node:module');

const upscalerRequire = createRequire(
    require.resolve('upscaler/node')
);

const tf = upscalerRequire('@tensorflow/tfjs-node');
const Upscaler = require('upscaler/node');
const model = require('@upscalerjs/esrgan-slim/4x');

const inputDir = path.resolve(
    process.argv[2] || 'images1'
);

const outputDir = path.resolve(
    process.argv[3] || 'images1_4x'
);

const upscaler = new Upscaler({ model });

async function main() {
    fs.mkdirSync(outputDir, { recursive: true });

    const files = fs.readdirSync(inputDir, {
        withFileTypes: true
    })
    .filter(file =>
        file.isFile() &&
        /\.(jpg|jpeg|png|bmp)$/i.test(file.name)
    )
    .map(file => file.name);

    console.log(`Found ${files.length} images`);
    console.log(`Input:  ${inputDir}`);
    console.log(`Output: ${outputDir}`);

    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const input = path.join(inputDir, file);

        const output = path.join(
            outputDir,
            `${path.parse(file).name}_4x.png`
        );

        if (fs.existsSync(output)) {
            console.log(`Skipping ${file}`);
            continue;
        }

        console.log(
            `[${i + 1}/${files.length}] Processing ${file}`
        );

        const start = Date.now();
        let image;
        let result;

        try {
            image = tf.node.decodeImage(
                fs.readFileSync(input), 3
            );

            result = await upscaler.upscale(image, {
                output: 'tensor',
                patchSize: 64,
                padding: 5
            });

            const png = await tf.node.encodePng(result);

            fs.writeFileSync(output, png);

            console.log(
                `Saved: ${output} (${result.shape[1]}x${result.shape[0]})`
            );

            console.log(
                `Time: ${((Date.now() - start) / 1000).toFixed(2)}s`
            );

        } catch (error) {
            console.error(`Failed processing ${file}. Error:`, error.message);
            process.exitCode = 1;
        } finally {
            image?.dispose();
            result?.dispose();
        }
    }

    await upscaler.dispose();
    console.log('Finished!');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});

