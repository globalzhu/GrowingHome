const sharp = require("sharp");
const path = require("node:path");
const root = path.resolve(__dirname, "../../apps/ios");
const mark = sharp(path.join(root, "Config/Mark.svg")).removeAlpha();
Promise.all([
  mark
    .clone()
    .png()
    .toFile(
      path.join(
        root,
        "GrowingHome/Assets.xcassets/AppIcon.appiconset/AppIcon.png",
      ),
    ),
  mark
    .clone()
    .resize(384)
    .png()
    .toFile(path.join(root, "GrowingHome/WelcomeMark.png")),
]).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
