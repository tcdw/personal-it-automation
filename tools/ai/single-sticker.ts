// To run this code you need to install the following dependencies:
// npm install @google/genai mime
// npm install -D @types/node

import { GoogleGenAI, type GenerateContentConfig } from "@google/genai";
import mime from "mime";
import { writeFile } from "fs";

function saveBinaryFile(fileName: string, content: Buffer) {
  writeFile(fileName, content, "utf8", (err) => {
    if (err) {
      console.error(`Error writing file ${fileName}:`, err);
      return;
    }
    console.log(`File ${fileName} saved to file system.`);
  });
}

async function main() {
  const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
  });
  const tools = [
    {
      googleSearch: {},
    },
  ];
  const config: GenerateContentConfig = {
    responseModalities: ["IMAGE"],
    imageConfig: {
      imageSize: "1K",
      aspectRatio: "1:1",
    },
    tools,
  };
  const model = "gemini-3-pro-image-preview";
  const contents = [
    {
      role: "user",
      parts: [
        {
          text: `绘制一张二次元风格的 Telegram Sticker。

## 基础注意事项

- 使用的人物是我的自设，人物特征：anime style, long white hair in ponytail, thin dark gray scrunchie, ahoge, bright blue eyes, slight blush, orange hoodie, black turtleneck, slim black pants, black boots
- 风格为 Q 版
- 放在一张白色背景的图片上
- 不要附带任何文字
- 只需要绘制头部就可以，但是不要粗暴的将底部裁切，也不要使用渐变
- 线条需要略粗一点，以应对图片被缩小显示的情况

## 具体需求

可爱风格的生气，头顶冒烟`,
        },
      ],
    },
  ];

  const response = await ai.models.generateContentStream({
    model,
    config,
    contents,
  });
  let fileIndex = 0;
  for await (const chunk of response) {
    if (
      !chunk.candidates ||
      !chunk.candidates[0] ||
      !chunk.candidates[0].content ||
      !chunk.candidates[0].content.parts
    ) {
      continue;
    }
    if (chunk.candidates?.[0]?.content?.parts?.[0]?.inlineData) {
      const fileName = `ENTER_FILE_NAME_${fileIndex++}`;
      const inlineData = chunk.candidates[0].content.parts[0].inlineData;
      const fileExtension = mime.getExtension(inlineData.mimeType || "");
      const buffer = Buffer.from(inlineData.data || "", "base64");
      saveBinaryFile(`${fileName}.${fileExtension}`, buffer);
    } else {
      console.log(chunk.text);
    }
  }
}

main();
