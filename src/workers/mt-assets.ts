// What the translation worker loads (mt.worker.ts): Marian (OPUS-MT) models converted by
// Xenova, each at the commit it was tested against, and the byte length and SHA-256 of
// every file the q8 pipeline reads there. The .onnx digests are the Git LFS object ids the
// commit names; the JSON files were hashed as served at that commit. A model or file not
// listed is refused (hf-pin.ts).
//
// One model per direction, to or from English. Pairs without English go through English
// with two models. Polish and Turkish have no usable English-to model at this size, so
// they translate only into English. Portuguese comes from the ROMANCE models, which take a
// target token on the English side.

export const REVISIONS: Record<string, string> = {
  'Xenova/opus-mt-ROMANCE-en': 'f60feaabe8bb435a5871e7702b25f53a01e770f8',
  'Xenova/opus-mt-de-en': '399dfd68706739fffd503f876093e455ae268a06',
  'Xenova/opus-mt-es-en': 'eadfd7c658a9d8929ac3b8e996b68a68e2c7d480',
  'Xenova/opus-mt-fr-en': '6b166a182780e118c997879d0ad5be4b53671644',
  'Xenova/opus-mt-it-en': 'fd0b89b9c052adc1f2f64152f555aa17353728be',
  'Xenova/opus-mt-nl-en': '82c42d95d1508037cbe7172d85fd4e940a2f3584',
  'Xenova/opus-mt-pl-en': 'aeaf0e003b045248c28a559a5ce6027b54ebdaba',
  'Xenova/opus-mt-ru-en': 'afe8c6c738ec81b6d033fd8f44f9678a639a7c67',
  'Xenova/opus-mt-tr-en': '78247f41f354af036d24e6f0f8a3d02c6806f96e',
  'Xenova/opus-mt-id-en': 'c38ef36c843b71177da903442835c3c870975fd6',
  'Xenova/opus-mt-vi-en': '541dfd72ec07e8f1563795e0224408ad8d729e80',
  'Xenova/opus-mt-en-ROMANCE': '9d2ba69ac80c8e8453c3d9a1e2323a0e7b8ca3cd',
  'Xenova/opus-mt-en-de': '1ca130c44c4c5441ef16d48aae521a424ab644f7',
  'Xenova/opus-mt-en-es': '4b002a4c7edd54a7ced58877258b87f7efd3f892',
  'Xenova/opus-mt-en-fr': '28726206f80896b90035bd99cccd5cc1e151f916',
  'Xenova/opus-mt-en-it': '075406e3c8c2c30634d4a1bd8f00c21d9e162011',
  'Xenova/opus-mt-en-nl': 'c3a0541231a7329b4492809fc2bd7ab7d2ceb0bc',
  'Xenova/opus-mt-en-ru': 'e050376e960175e8ddc5cff85025dc8436cddd68',
  'Xenova/opus-mt-en-id': 'b3b41f654c2fb3286d007dee1da7b0f47fd27d82',
  'Xenova/opus-mt-en-vi': '30bcd461c0d7338ad106b36314d3eedc2d4e998c',
}

export const FILES: Record<string, Record<string, readonly [size: number, sha256: string]>> = {
  'Xenova/opus-mt-ROMANCE-en': {
    'config.json': [1361, 'df1876a346b1852ef4590bc74c6e180eb2ba10193cf2bded24c31876f357d83c'],
    'generation_config.json': [293, 'b743baabb7da4c1a2f19fe558bd6b4c0c7c3b0762fcb5ca7a48fe5a2c2219803'],
    'tokenizer.json': [6120151, '34979cc78f4dfa92f7b39ad8f0d4068dc7d1be61940f09db5ac77818e013bd99'],
    'tokenizer_config.json': [503, '3e2f209841b92e5ed7cbb188e5bb2c2bcbb05afaef4777e3d03b4c4cc25da334'],
    'onnx/encoder_model_quantized.onnx': [52899741, '13750ba31ee80c88f6bbb28aa03320674c50394efb95f791d5c4f5c8894232bf'],
    'onnx/decoder_model_merged_quantized.onnx': [60212803, '5c0d95a8072a463c747343cf25ac9b4a17e9a90e08131e7efab12691ca13c979'],
  },
  'Xenova/opus-mt-de-en': {
    'config.json': [1376, '6754743ec4754957d8552dad869d1314f3af6626b67446ec4cebe5e2fbaa0fc4'],
    'generation_config.json': [293, 'cd16a899388283889c6e87b903c689ce73430aaa18335415f9d9ea770606538e'],
    'tokenizer.json': [5498450, '8e0fcf45621ea87fa680c7f9969c37a7f819c1f4c7658a2e6e0879b866a14b17'],
    'tokenizer_config.json': [280, 'e3687c40400600366d9b073a3fd9f75dc8b40d5a9d6e5c92544cf2e9592abe6c'],
    'onnx/encoder_model_quantized.onnx': [49366942, '4cedda8f8c89b72a42b3c6cd1e7a27f2de24457093e3bf80cb3e46829641fcd8'],
    'onnx/decoder_model_merged_quantized.onnx': [56652404, '4712800584b2d77c2f9e620bf29523e2b20b62f65ade5011ee01780e2b0ea5d3'],
  },
  'Xenova/opus-mt-es-en': {
    'config.json': [1433, 'fab3a7f93185bc5aa7b419f6a1e6e74d98c8f2a506c94493d3019bf46da3478d'],
    'generation_config.json': [293, 'b743baabb7da4c1a2f19fe558bd6b4c0c7c3b0762fcb5ca7a48fe5a2c2219803'],
    'tokenizer.json': [6262682, '285eb29e7155ee48851a77960797813f86a125f70d2c1a124f613f1fbd2b19c3'],
    'tokenizer_config.json': [282, 'e1fac15a910169d5b5ec07a13b0374273626a239b5142db10be229ca66cc52a9'],
    'onnx/encoder_model_quantized.onnx': [52899742, 'c01e70f8455efc350831aa2af7ed187b16829241f0018ba07d1ba643a391bc18'],
    'onnx/decoder_model_merged_quantized.onnx': [60212804, '4cd91ab30240d295ce907b5100826031838c672005e57e524d711122d75605fa'],
  },
  'Xenova/opus-mt-fr-en': {
    'config.json': [1411, '6c2851f154d7b88c7767e4fdcf8a5694a36a456bfa6cbcde1b13fdbade3b56f6'],
    'generation_config.json': [293, 'f9a4824ec78c61b4a95afc43bbb6a9545a44ccf1c01d0963a286e799b9e7b256'],
    'tokenizer.json': [5637839, '8391785c1a2139e7af4678571ccd8dc654ecbb72e4be186940f65d7c604f0246'],
    'tokenizer_config.json': [280, 'bba9e6b1e3b9724d15ebacaf11eaac360c5ae3f4139bcdef0ee1610592eaa3fe'],
    'onnx/encoder_model_quantized.onnx': [50090398, 'e727cb26ac6bf816394c49671af69c9ae5798868fed1e40849872415dffc1772'],
    'onnx/decoder_model_merged_quantized.onnx': [57381512, '73bc7ac8e29c42e6f212ebcc29a2991d3646a04aabb642c0036aa54b40e4e1a9'],
  },
  'Xenova/opus-mt-it-en': {
    'config.json': [1376, '4b82a23b7a91b213a934db70d0a33712a739fdd7c5686b02d89642d7dcfc7ac4'],
    'generation_config.json': [293, 'bab9fcae043547da07e13c701f77cf55b6b1517d6f73848c5c4476e7255da512'],
    'tokenizer.json': [7942314, 'c19e1dac8287ec5c5d47a0d81be5e0fd11755666b996c764ef4d13bb8117e3a2'],
    'tokenizer_config.json': [280, 'b0039f5c755ca180319fc4cd689398a62cd4a67042538158271f199437f0cccd'],
    'onnx/encoder_model_quantized.onnx': [60773278, 'a025d2d85c90da23880116b67175e43e71921d8d2bf446b9f1eacdc86015aa4c'],
    'onnx/decoder_model_merged_quantized.onnx': [68147852, 'aebc2789cd2ef8062fbda020bac90b61e68458ba98a4c43cea63c1d2310ba2b8'],
  },
  'Xenova/opus-mt-nl-en': {
    'config.json': [1376, 'e03f36d5475954f1c09b08d0da68d6ea06a051e299a399e740554ed768d2a99c'],
    'generation_config.json': [293, 'b11b1ae60dbb7656d021197a8883e81004dbdb74652df9d113f2efe2ca0dd974'],
    'tokenizer.json': [6433167, 'c6b55d9ac70b2a566f0307c6f80d3136fb839ed8e70bb16186324747df58668b'],
    'tokenizer_config.json': [280, '7e7b5a6712709169fe3bcd7fe1bfb851310e09b4ef70a7e39b176de30e420657'],
    'onnx/encoder_model_quantized.onnx': [53937566, '7b8b1e9071bed8e2394e3bd2f65b952700b1dd1293d087141134c8bac018653b'],
    'onnx/decoder_model_merged_quantized.onnx': [61258736, 'ad4df9a08f16952c0d9ee06807f54d62fcd07a9109c2c0b8ea05a4422d7bf4d7'],
  },
  'Xenova/opus-mt-pl-en': {
    'config.json': [1376, '98ccffdad4d25169e4621b05b70824b93855fcc1ac9e917a6faef0ead4d6c799'],
    'generation_config.json': [293, '58d0f9d875ca857930d2e8425c7dd093eef4799d56e6ca94bc067650d001248d'],
    'tokenizer.json': [6118576, '788e7e69a1dcb862ced197e440581bfcb672b37173dd0c5ff55649c7c8394f74'],
    'tokenizer_config.json': [280, 'd29a00bce5fa370984ef9bd8c612625b90d9a4843cffd27c067fde320080dfe0'],
    'onnx/encoder_model_quantized.onnx': [52095390, '2416eb3c6db52a2d116539bf673b596e6a3d1453153b17778e85c9f55249c832'],
    'onnx/decoder_model_merged_quantized.onnx': [59402168, '9ad9da5bce473ca06a9b0a3dbf0793675827e5668ab501e5dc65dac8cecd93ba'],
  },
  'Xenova/opus-mt-ru-en': {
    'config.json': [1376, '60dc7d0906dbe42a1d740cdd7e84ce1534685b81fbe16005a0301adac69086ce'],
    'generation_config.json': [293, '9bcb507fa6117b07870df6627294b878b0710a55bc3abc9cf0db980e0c48fe2c'],
    'tokenizer.json': [7205388, '981cd3d9fef6bb4dda8082afda716b65deb6717cb3ef35ac0b57002c09dec2bb'],
    'tokenizer_config.json': [280, 'c0710ba5ee70ccb2d0e6b0092139d00f370b9c4783c4b077584cb3cc8f7ac4e0'],
    'onnx/encoder_model_quantized.onnx': [51628446, 'c10df0466540534bb70c4402d539c349b8bfa9968184cad89f51408cf13e7eb7'],
    'onnx/decoder_model_merged_quantized.onnx': [58931576, '25e7ff97b201bce64ab9c39749761d657b70b8602bcbc1ce01c67f713e90ffdf'],
  },
  'Xenova/opus-mt-tr-en': {
    'config.json': [1376, 'c7997f0312362bd4b67b8f5184dd0ce9a09a8c6bfe76bddd1f7c5d1c58966fe0'],
    'generation_config.json': [293, '606d03551f5442faaf22ebb638b10ddd7210c40cd13cb4d2193b9e4e874b3df3'],
    'tokenizer.json': [6123578, '1aef432629956f2df4e06b2c7e703daaddcaf0c23ab45c7bfd5d253be954f32f'],
    'tokenizer_config.json': [280, '73ced36b78140c779b6d98143e72b5cefbc4cc423acd5a5554d84e4f766132dc'],
    'onnx/encoder_model_quantized.onnx': [51562398, 'b9b73903b99de7303f3c465b335a9cb695ba6c9c93ef527064f5fe2cf7a3235f'],
    'onnx/decoder_model_merged_quantized.onnx': [58865012, 'b32325078cf0370f3741a2b22f2bc11a94e219c6ecc56a27eaee1e0f40e24b04'],
  },
  'Xenova/opus-mt-id-en': {
    'config.json': [1376, 'e8fe07ea417e891275ce8e44588b34148bc04861be03ed8a3287e34e99e91bf6'],
    'generation_config.json': [293, 'cec8dec2c5df02c7c155b736f459ad5b0cf28072649b77fd8bfe5af918cd370d'],
    'tokenizer.json': [5291338, 'a14ba2391d9a1a4be8d6515590d1dcdf548a7701caf2eb431070784f23e06861'],
    'tokenizer_config.json': [280, '8e8e398e97233461d3c87cdb5a2a0418ece9bdb542daf379dabb4045315d97cd'],
    'onnx/encoder_model_quantized.onnx': [47674782, 'c5ab889ecf81e120e53f0f39800c0609d8d77b6c4a32212d73a85e3cfeb66293'],
    'onnx/decoder_model_merged_quantized.onnx': [54947024, 'd65eeab370c2873bdf22a7b2b311f0f636aa693b8edd55c60b6b1db8473268dd'],
  },
  'Xenova/opus-mt-vi-en': {
    'config.json': [1389, 'c62a203a0183755af37b96a33cc125e7f74f97c1e90aaae1d1f404fd8a42eea8'],
    'generation_config.json': [293, '44f2c9011a9087c5ec93a1671066a4a59a7a8c00c03e84a6ecac0d840926566b'],
    'tokenizer.json': [5169708, 'c41cc5afd26c053770b60e1031577bb7a8e2f3c2eeacde2a34f5c15abfd4eafd'],
    'tokenizer_config.json': [282, '0221122d916f6f230d6b1967644457745aa01514e054897f62b8c6b419460ceb'],
    'onnx/encoder_model_quantized.onnx': [47133597, 'fa7bd78e8bed6bdc03728f62f1592c4bb52d9e12795496604c1e990e102abdb2'],
    'onnx/decoder_model_merged_quantized.onnx': [54401611, '540edbcc08bab0b42c03576a759fd9b4d5fc99996ac3178630733916dc2325cb'],
  },
  'Xenova/opus-mt-en-ROMANCE': {
    'config.json': [1508, 'dc4f6f9ffbbf1196ff9e8329e5666fe190aef1b1c6806649d86b962b9bde292c'],
    'generation_config.json': [293, 'b743baabb7da4c1a2f19fe558bd6b4c0c7c3b0762fcb5ca7a48fe5a2c2219803'],
    'tokenizer.json': [6117691, '31cabbd7e3857f21bcde266b0e84585ef3282133acce42d3765e8f31cb5f4040'],
    'tokenizer_config.json': [503, '666d091bdf094d476aac60b645efd7d18cac468510f5c71b327b7ae937126e05'],
    'onnx/encoder_model_quantized.onnx': [52899742, 'b4ddfd9338ba3d7c6b9c2d1410ed94fb7e06741226918cef6148031101bbd019'],
    'onnx/decoder_model_merged_quantized.onnx': [60212804, 'b5f6d442da7fa69f9d500df90373d2fdca4f799c43696b41888353b5c3c8eb13'],
  },
  'Xenova/opus-mt-en-de': {
    'config.json': [1411, '517955ebf66cd6523f9982851dd41771b74fb2d9c00b4933ba2922ac7a63336f'],
    'generation_config.json': [293, 'cd16a899388283889c6e87b903c689ce73430aaa18335415f9d9ea770606538e'],
    'tokenizer.json': [5498450, '8e0fcf45621ea87fa680c7f9969c37a7f819c1f4c7658a2e6e0879b866a14b17'],
    'tokenizer_config.json': [280, '4500a1295197174119cf17f9b2e6eab2d5c3a9c64009fb1e37ebd2868bf1161c'],
    'onnx/encoder_model_quantized.onnx': [49366942, '15834b45fabd2dfb8c6c029b3ca3e7289aeefd90ece798ce42bcf548d1bd3b8d'],
    'onnx/decoder_model_merged_quantized.onnx': [56652404, '8b46a825964cdd182fe47cc780f0fb87d357eae1f47cf20aa63c1c09be5b510c'],
  },
  'Xenova/opus-mt-en-es': {
    'config.json': [1468, '499eae1f97eeba63172fc884f92fd727ae803b7ceb79c0f653aa4b011152af2f'],
    'generation_config.json': [293, 'b743baabb7da4c1a2f19fe558bd6b4c0c7c3b0762fcb5ca7a48fe5a2c2219803'],
    'tokenizer.json': [6262682, '285eb29e7155ee48851a77960797813f86a125f70d2c1a124f613f1fbd2b19c3'],
    'tokenizer_config.json': [282, 'dfb00189b823fb0f15464e9c4e68dd8594f5e5ef5f8dc497468a37741e73aa1f'],
    'onnx/encoder_model_quantized.onnx': [52899742, '03434edd1147e6c49e22066e9dc5888235e99cc35a6711d1c4ea5b06455d5da9'],
    'onnx/decoder_model_merged_quantized.onnx': [60212804, '58ee5ddd6e22d1693d8722b90c1486afb93700a4376cf28fd74175052ad530ae'],
  },
  'Xenova/opus-mt-en-fr': {
    'config.json': [1411, 'b522b73fcc86f77981349c1df2a2e041eed0dbcbea4acf2635019cf21d51ffc0'],
    'generation_config.json': [293, 'f9a4824ec78c61b4a95afc43bbb6a9545a44ccf1c01d0963a286e799b9e7b256'],
    'tokenizer.json': [5637839, '8391785c1a2139e7af4678571ccd8dc654ecbb72e4be186940f65d7c604f0246'],
    'tokenizer_config.json': [280, 'eb8dfaa142fe03627c8d035415f56c46284b6ee4a16e54c6e8236928ac5a1170'],
    'onnx/encoder_model_quantized.onnx': [50090398, '0a81bdba62f53223740a8c6c6f58e716eba8ea1f92dfa569caf27ed5e3b6a0f7'],
    'onnx/decoder_model_merged_quantized.onnx': [57381512, '333b244bce16023df04541c8cf9fd60aec9b0569da393c4b831d561897b0bda8'],
  },
  'Xenova/opus-mt-en-it': {
    'config.json': [1376, '1cf40ab3aa16e8b6ea7c9766981de1da705a161564c0d5ad187c1e62e5c8ee85'],
    'generation_config.json': [293, '15a4ad1f54640380c5119641a6a6247862bd32dc982b8170024d9d03eb3831a2'],
    'tokenizer.json': [7904597, 'fb93411d5198eb85753bbd68e9ac24ccb42071003214851b2f37c81f2ea50416'],
    'tokenizer_config.json': [280, '39ab5df0b1163bfa8a2728c37a3e81dc14a5ee910dcd33f49d46132f26bc4744'],
    'onnx/encoder_model_quantized.onnx': [60597150, 'b51c5110c7ba356ef01ee400d427afe162e657de1d7a2e9a40deedd811b49e6f'],
    'onnx/decoder_model_merged_quantized.onnx': [67970348, 'f9db146ed7665ea7d437dc4df564e3af5df923366de4d52aaf2c4b4e3e4ae4f1'],
  },
  'Xenova/opus-mt-en-nl': {
    'config.json': [1376, '3469caf791a6a038451e418d4254434087c94afc7d9676c03d38b9c64ce258c5'],
    'generation_config.json': [293, 'd22743c9c80fd838a33581944bdbe6f86b1374ec5d851d954430dd3f2d2552d1'],
    'tokenizer.json': [6433167, 'c6b55d9ac70b2a566f0307c6f80d3136fb839ed8e70bb16186324747df58668b'],
    'tokenizer_config.json': [280, '75fc8adb60ba4b1d9fd242e0c73e1e38e9571e6822a2601ab78dd917fddaadfe'],
    'onnx/encoder_model_quantized.onnx': [53937565, '0febb990f8ca8ed9fd3e0017dfcb55ec5293999f20ead81d2bb4370e9e3120ff'],
    'onnx/decoder_model_merged_quantized.onnx': [61258735, '5f8034fddc4cdcb6fa6c3b64a06e1cd9b1955c0c6dcd13e0e47610ab99ac4a99'],
  },
  'Xenova/opus-mt-en-ru': {
    'config.json': [1376, 'db16bf0ea7bac239273214c3b9ab44577884227371a9a25e0191b7baf8d6f167'],
    'generation_config.json': [293, '885345001ac4f978b5e295a04eb6bd6c346ebc7381e30d5b3dd927b178d8a5ef'],
    'tokenizer.json': [7205388, '981cd3d9fef6bb4dda8082afda716b65deb6717cb3ef35ac0b57002c09dec2bb'],
    'tokenizer_config.json': [280, 'cafb5494f14bc8d395cc02ddaeeb0f8d85b0d9e20fd48371b5edc104cc2020ba'],
    'onnx/encoder_model_quantized.onnx': [51628446, '97f28d8295d231b7da721ded06fa8c034787df2122cd8f85b904abdc4d15bd53'],
    'onnx/decoder_model_merged_quantized.onnx': [58931576, '7efefcd793a5663bc204224a92a123524f3dfe2ffad59e5f73d6734d1b11ad04'],
  },
  'Xenova/opus-mt-en-id': {
    'config.json': [1376, 'dc133cd3b445e4af3808fb7bfac9a0424611a10da64b94668f6865b28d4214f4'],
    'generation_config.json': [293, 'd4e0765f12ffef46264dce555b3f5c07d3cefe705cb1f0faef4bf374cb4f47fe'],
    'tokenizer.json': [5291338, 'a14ba2391d9a1a4be8d6515590d1dcdf548a7701caf2eb431070784f23e06861'],
    'tokenizer_config.json': [280, '45b90c0bc4c60090ed9150e7997d339e9d11a7a122cf73ba2a704adcb9603085'],
    'onnx/encoder_model_quantized.onnx': [47674781, '9bfc9cf0f400f86ec11da24b2f56380fcfabab17fb2dbcf7bb4c1754b7076e24'],
    'onnx/decoder_model_merged_quantized.onnx': [54947023, '0a59ebfe85137a21055d9f73d9f83a59487f0cff31db452c7db3b6cdeca8e7c2'],
  },
  'Xenova/opus-mt-en-vi': {
    'config.json': [1389, '0c5ab981c2f5a4878c78522c8a61e3d733f5e3be6b1f83b68bbfb7f00e604637'],
    'generation_config.json': [293, '621eef69f7a1c7eff4bd5c696a113bd773de03e985f0a382b2c2e21002804dd2'],
    'tokenizer.json': [5163544, '0e8bf67ccde0948009d8fe4254beb6e0df7df2950b627c9e53324a9857789a80'],
    'tokenizer_config.json': [282, '51777ca2be47ccea798ad6e1457efbf8fcff1067258b21c6de7f834e1f4fa198'],
    'onnx/encoder_model_quantized.onnx': [47105950, 'dfcd7a32be3fdd21cbcf5d354520d626f1768fd6e205ca62a6a11a4641d31f36'],
    'onnx/decoder_model_merged_quantized.onnx': [54373748, '1cfc6a84f9c189e6928c9710b281fae3f1f42d4ffbba109e7b4ec8e31ceb06dd'],
  },
}

/** Model for each language into English. */
export const TO_EN: Record<string, string> = {
  pt: 'Xenova/opus-mt-ROMANCE-en',
  es: 'Xenova/opus-mt-es-en',
  fr: 'Xenova/opus-mt-fr-en',
  it: 'Xenova/opus-mt-it-en',
  de: 'Xenova/opus-mt-de-en',
  nl: 'Xenova/opus-mt-nl-en',
  pl: 'Xenova/opus-mt-pl-en',
  ru: 'Xenova/opus-mt-ru-en',
  tr: 'Xenova/opus-mt-tr-en',
  id: 'Xenova/opus-mt-id-en',
  vi: 'Xenova/opus-mt-vi-en',
}

/** Model for English into each language. */
export const FROM_EN: Record<string, string> = {
  pt: 'Xenova/opus-mt-en-ROMANCE',
  es: 'Xenova/opus-mt-en-es',
  fr: 'Xenova/opus-mt-en-fr',
  it: 'Xenova/opus-mt-en-it',
  de: 'Xenova/opus-mt-en-de',
  nl: 'Xenova/opus-mt-en-nl',
  ru: 'Xenova/opus-mt-en-ru',
  id: 'Xenova/opus-mt-en-id',
  vi: 'Xenova/opus-mt-en-vi',
}

/** Download size of a model, from its pinned files. */
export function modelBytes(model: string): number {
  return Object.values(FILES[model] ?? {}).reduce((n, [size]) => n + size, 0)
}

// Not named like the speech cache: the service worker deletes every cache under that
// prefix except the current speech one (sw.ts). Files are checked against FILES whenever
// they are read, so a changed pin needs no new name.
export const MT_CACHE = 'translation-models'
