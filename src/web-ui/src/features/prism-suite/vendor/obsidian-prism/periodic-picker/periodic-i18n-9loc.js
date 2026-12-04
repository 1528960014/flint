// Obsidian Prism — 3D Periodic Picker 9-Locale Detail Dictionary (UMD, sliceable per target locale)
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && typeof module.exports === 'object') module.exports = api;
  if (root && typeof root === 'object') root.__agPeriodicI18n9Loc = api;
  if (typeof globalThis === 'object' && globalThis) globalThis.__agPeriodicI18n9Loc = api;
  if (typeof window === 'object' && window) window.__agPeriodicI18n9Loc = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this, function () {
  'use strict';

  var GRP_K = ['nonmetal', 'noble', 'alkali', 'alkaline', 'metalloid', 'halogen', 'post-transition', 'transition', 'lanthanoid', 'actinoid'];
  var EFF_K = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  var AUX_K = ['orchestrator', 'flash', 'claude-opus', 'claude-sonnet', 'gpt-oss', 'blind'];
  var EL_K = ['1', '6', '10', '18', 'fallback'];

  function mkMap(ks, vs) {
    var o = {};
    for (var i = 0; i < ks.length; i += 1) o[ks[i]] = vs[i];
    return o;
  }

  function mkLocale(groups, eff, elTag, elLore, elScenes, auxTag, auxScenes) {
    return {
      groups: mkMap(GRP_K, groups),
      eff: mkMap(EFF_K, eff.split('|')),
      elTag: mkMap(EL_K, elTag),
      elLore: { 1: elLore[0], 6: elLore[1], 10: elLore[2], 18: elLore[3] },
      elScenes: mkMap(EL_K, elScenes.map(function (s) { return s.split('|'); })),
      auxTag: mkMap(AUX_K, auxTag),
      auxScenes: mkMap(AUX_K, auxScenes.map(function (s) { return s.split('|'); })),
    };
  }

  var ZH_TW_EL_PAIRS =
    '氢氫,锂鋰,铍鈹,钠鈉,镁鎂,铝鋁,硅矽,钾鉀,钙鈣,钪鈧,钛鈦,钒釩,铬鉻,锰錳,铁鐵,钴鈷,镍鎳,铜銅,锌鋅,镓鎵,锗鍺,铷銣,锶鍶,钇釔,锆鋯,铌鈮,钼鉬,锝鎝,钌釕,铑銠,钯鈀,银銀,镉鎘,铟銦,锡錫,锑銻,碲碲,铯銫,钡鋇,镧鑭,铪鉿,钽鉭,钨鎢,铼錸,锇鋨,铱銥,铂鉑,铊鉈,铅鉛,铋鉍,钋釙,砹砈,钫鍅,镭鐳,锕錒,𬬻鑪,𬭊𨧀,𬭳𨭎,𬭛𨨏,𬭶𨭆,鿏䥑,𫟼鐽,𬬭錀,𫓧鈇,镆鏌,𫟷鉝,铈鈰,镨鐠,钕釹,钷鉕,钐釤,铕銪,钆釓,铽鋱,镝鏑,钬鈥,铒鉺,铥銩,镱鐿,镥鑥,钍釷,镤鏷,铀鈾,镎錼,钚鈽,镅鋂,锔鋦,锫鉳,锎鉲,锿鑀,镄鐨,钔鍆,锘鍩,铹鐒';
  var ZH_TW_EL_MAP = {};
  ZH_TW_EL_PAIRS.split(',').forEach(function (pair) {
    var cs = Array.from(pair);
    if (cs.length >= 2) ZH_TW_EL_MAP[cs[0]] = cs[1];
  });

  var PACKS = {
    'zh-CN': mkLocale(
      ['活泼非金属', '稀有气体', '碱金属', '碱土金属', '类金属', '卤素', '后过渡金属', '过渡金属', '镧系稀土', '锕系元素'],
      '关闭|极低|低思考|中思考|高思考|超高|极高',
      [
        '第 1 族活泼非金属 · 轻量疾速高吞吐并发推理核',
        '第 14 族四价碳基核心 · 旗舰深度合成与复杂工程主力',
        '第 18 族稀有气体 · 低延迟流式多模态与创意前端核',
        '第 18 族稀有气体 · 高审美多模态视觉质检与精密分析核',
        'Google 化学元素直连序列 · 原生全模态长窗口推理核',
      ],
      [
        '第 1 族 · 活泼非金属 · 轻量疾速高吞吐推理核',
        '第 14 族 · 四价碳基核心 · 旗舰深度推理与工程主力',
        '第 18 族 · 稀有气体 · 灵动多模态与敏捷响应核',
        '第 18 族 · 稀有气体 · 视觉审美与均衡分析核',
      ],
      ['高频检索|512K 并发|极速响应', '深度推理|512K 架构|代码主力', '流式编码|多模态|创意前沿', '视觉验证|512K 审校|精密分析', '通用推理|代码生成|512K 长窗'],
      [
        '星云紫蓝×暖金自锁编排开关 · 主核规划 + 1H 高速卸载',
        '电光青蓝亚秒级响应核 · 大规模代码检索与高频分诊主力',
        'Anthropic 陶土暖珀晶体旗舰 · 深度审计、架构思辨与细腻写作核',
        'Anthropic 陶土暖珀敏捷编码核 · 高频组件构建与工具链协同主力',
        '极简银青冰薄荷逻辑矩阵推理核 · 后端逻辑交叉核验与开放权重推理',
        '定制 CNC 铝合金 2x3 副盘预留扩展键位 · 暗刻阳极盲键',
      ],
      ['双核规划|512K 路由|1H 卸载', '极速检索|日志初筛|高频并发', '深度审阅|架构思辨|精工写作', '前端精工|敏捷迭代|工具协同', '算法推演|后端盲审|逻辑校验', '扩展席位|暗刻盲键|AUX-06']
    ),
    'zh-TW': mkLocale(
      ['活潑非金屬', '稀有氣體', '鹼金屬', '鹼土金屬', '類金屬', '鹵素', '後過渡金屬', '過渡金屬', '鑭系稀土', '錒系元素'],
      '關閉|極低|低思考|中思考|高思考|超高|極高',
      [
        '第 1 族活潑非金屬 · 輕量疾速高吞吐並發推理核',
        '第 14 族四價碳基核心 · 旗艦深度合成與複雜工程主力',
        '第 18 族稀有氣體 · 低延遲串流多模態與創意前端核',
        '第 18 族稀有氣體 · 高審美多模態視覺質檢與精密分析核',
        'Google 化學元素直連序列 · 原生全模態長視窗推理核',
      ],
      [
        '第 1 族 · 活潑非金屬 · 輕量疾速高吞吐推理核',
        '第 14 族 · 四價碳基核心 · 旗艦深度推理與工程主力',
        '第 18 族 · 稀有氣體 · 靈動多模態與敏捷回應核',
        '第 18 族 · 稀有氣體 · 視覺審美與均衡分析核',
      ],
      ['高頻檢索|512K 並發|極速回應', '深度推理|512K 架構|程式主力', '串流編碼|多模態|創意前沿', '視覺驗證|512K 審校|精密分析', '通用推理|程式生成|512K 長窗'],
      [
        '星雲紫藍×暖金自鎖編排開關 · 主核規劃 + 1H 高速卸載',
        '電光青藍亞秒級回應核 · 大規模程式碼檢索與高頻分診主力',
        'Anthropic 陶土暖珀晶體旗艦 · 深度審計、架構思辨與細膩寫作核',
        'Anthropic 陶土暖珀敏捷編碼核 · 高頻元件建置與工具鏈協同主力',
        '極簡銀青冰薄荷邏輯矩陣推理核 · 後端邏輯交叉核驗與開放權重推理',
        '客製 CNC 鋁合金 2x3 副盤預留擴充鍵位 · 暗刻陽極盲鍵',
      ],
      ['雙核規劃|512K 路由|1H 卸載', '極速檢索|日誌初篩|高頻並發', '深度審閱|架構思辨|精工寫作', '前端精工|敏捷迭代|工具協同', '演算法推演|後端盲審|邏輯校驗', '擴充席位|暗刻盲鍵|AUX-06']
    ),
    en: mkLocale(
      ['Reactive Nonmetal', 'Noble Gas', 'Alkali Metal', 'Alkaline Earth Metal', 'Metalloid', 'Halogen', 'Post-Transition Metal', 'Transition Metal', 'Lanthanoid Series', 'Actinoid Series'],
      'Off|Minimal|Low|Medium|High|Extra|Max',
      [
        'Group 1 Reactive Nonmetal · Agile High-Throughput Reasoning Core',
        'Group 14 Tetravalent Carbon · Flagship Deep Synthesis & Architecture',
        'Group 18 Noble Gas · Luminous Low-Latency Multimodal & UI Craft',
        'Group 18 Noble Gas · High-Aesthetic Visual QA & Balanced Precision',
        'Google Chemical Element Series · Native Long-Context Core',
      ],
      [
        'Group 1 · Reactive Nonmetal · Agile High-Throughput Reasoning',
        'Group 14 · Tetravalent Carbon Core · Flagship Deep Synthesis',
        'Group 18 · Noble Gas · Luminous Low-Latency Multimodal',
        'Group 18 · Noble Gas · Balanced Precision & Visual Craft',
      ],
      ['Fast Search|512K Shard|Low Latency', 'Reasoning|512K Arch|Code Pro', 'Live Coding|Multimodal|UI Craft', 'Visual QA|512K Audit|Precision', 'Reasoning|Code Gen|512K Ctx'],
      [
        'Dual-Core Latching Mode Switch · Planner Core + 1H Offload',
        'Sub-Second Hyper-Velocity Core · Rapid Codebase Exploration & Triage',
        'Flagship Artisan Reasoning · Deep Code Audit & Nuanced Synthesis',
        'Balanced Agile Coding Core · Rapid UI Engineering & Tool Use',
        'Silver-Mint Logic Matrix · Backend Cross-Verification & Math',
        'Bespoke CNC 2x3 Aux Macro Pad Reserved Anodized Blind Keycap',
      ],
      ['Dual-Core|512K Route|1H Offload', 'Fast Search|Log Triage|Parallel', 'Code Audit|Deep Debug|Craft', 'UI Craft|Fast Build|Tool Use', 'Algorithms|Audit|Logic Check', 'Reserved|Blind Cap|AUX-06']
    ),
    ja: mkLocale(
      ['非金属元素', '希ガス', 'アルカリ金属', 'アルカリ土類金属', '半金属', 'ハロゲン', '貧金属', '遷移金属', 'ランタノイド', 'アクチノイド'],
      'オフ|極低|低|中|高|超高|最大',
      [
        '第 1 族非金属 · 軽量・高スループット並列推論コア',
        '第 14 族炭素コア · 旗艦級の深層統合と複雑設計主力',
        '第 18 族希ガス · 低遅延マルチモーダルと UI 制作コア',
        '第 18 族希ガス · 視覚品質検証と精密バランス分析コア',
        'Google 元素直結シリーズ · ネイティブ長文脈推論コア',
      ],
      [
        '第 1 族 · 非金属 · 軽量・高スループット推論',
        '第 14 族 · 四価炭素コア · 旗艦級の深層統合',
        '第 18 族 · 希ガス · 低遅延マルチモーダル応答',
        '第 18 族 · 希ガス · バランス精度と視覚クラフト',
      ],
      ['高速検索|512K 並列|低遅延', '深層推論|512K 設計|主力開発', 'ライブ実装|多モーダル|UI 制作', '視覚検証|512K 監査|精密分析', '汎用推論|コード生成|512K 文脈'],
      [
        'デュアルコア固定スイッチ · 主計画コア + 1H 高速実行',
        'サブ秒応答コア · 大規模コード検索と高速トリアージ',
        '旗艦アルチザン推論 · 深いコード監査と繊細な統合',
        '均衡アジャイル実装コア · 高速 UI 構築とツール連携',
        'ロジック行列推論コア · バックエンド検証と数理推論',
        '2x3 拡張パッド予約スロット · 陽極酸化ブラインドキー',
      ],
      ['二重コア|512K ルート|1H 実行', '高速検索|ログ仕分け|並列処理', '深層監査|設計検証|執筆支援', 'UI 実装|高速反復|ツール連携', 'アルゴリズム|相互検証|論理検査', '予約枠|盲鍵|AUX-06']
    ),
    ko: mkLocale(
      ['비금속', '비활성 기체', '알칼리 금속', '알칼리 토금속', '준금속', '할로젠', '전이후 금속', '전이 금속', '란타넘족', '악티늄족'],
      '끔|최소|낮음|보통|높음|초고|최대',
      [
        '1족 비금속 · 경량 고속 대용량 병렬 추론 코어',
        '14족 탄소 코어 · 플래그십 심층 통합 및 아키텍처 주력',
        '18족 비활성 기체 · 저지연 멀티모달 및 UI 제작 코어',
        '18족 비활성 기체 · 시각 품질 검증 및 정밀 분석 코어',
        'Google 원소 직결 시리즈 · 네이티브 장문맥 추론 코어',
      ],
      [
        '1족 · 비금속 · 경량 고속 추론',
        '14족 · 4가 탄소 코어 · 플래그십 심층 통합',
        '18족 · 비활성 기체 · 저지연 멀티모달',
        '18족 · 비활성 기체 · 균형 정밀도 및 시각 완성도',
      ],
      ['고속 검색|512K 병렬|저지연', '심층 추론|512K 설계|주력 코딩', '실시간 코딩|멀티모달|UI 제작', '시각 검증|512K 감사|정밀 분석', '범용 추론|코드 생성|512K 문맥'],
      [
        '듀얼 코어 래치 스위치 · 플래너 코어 + 1H 고속 오프로드',
        '서브초 초고속 코어 · 대규모 코드 탐색 및 빠른 분류',
        '플래그십 장인 추론 · 심층 코드 감사 및 정교한 통합',
        '균형 애자일 코딩 코어 · 빠른 UI 구현 및 도구 협업',
        '로직 매트릭스 추론 코어 · 백엔드 교차 검증 및 수리 추론',
        '2x3 보조 패드 예약 슬롯 · 아노다이징 블라인드 키캡',
      ],
      ['듀얼 코어|512K 라우팅|1H 오프로드', '고속 검색|로그 분류|병렬 처리', '코드 감사|심층 디버그|정교한 작성', 'UI 제작|빠른 구현|도구 협업', '알고리즘|교차 감사|논리 검증', '예약 슬롯|블라인드|AUX-06']
    ),
    es: mkLocale(
      ['No metal', 'Gas noble', 'Metal alcalino', 'Metal alcalinotérreo', 'Metaloide', 'Halógeno', 'Metal de post-transición', 'Metal de transición', 'Serie de los lantánidos', 'Serie de los actínidos'],
      'Apag.|Mín.|Bajo|Medio|Alto|Extra|Máx.',
      [
        'Grupo 1 No metal · Núcleo ágil de alto rendimiento',
        'Grupo 14 Carbono · Síntesis profunda y arquitectura insignia',
        'Grupo 18 Gas noble · Multimodal de baja latencia e interfaces',
        'Grupo 18 Gas noble · Control visual y precisión equilibrada',
        'Serie Elemento Google · Núcleo nativo de contexto largo',
      ],
      [
        'Grupo 1 · No metal · Razonamiento ágil de alto rendimiento',
        'Grupo 14 · Núcleo de carbono · Síntesis profunda insignia',
        'Grupo 18 · Gas noble · Multimodal de baja latencia',
        'Grupo 18 · Gas noble · Precisión equilibrada y calidad visual',
      ],
      ['Búsqueda rápida|512K paralelo|Baja latencia', 'Razonamiento|Arq. 512K|Código Pro', 'Código fluido|Multimodal|UI Craft', 'Control visual|Auditoría 512K|Precisión', 'Razonamiento|Código|Contexto 512K'],
      [
        'Interruptor dual · Planificador principal + descarga en 1H',
        'Núcleo ultrarrápido · Exploración de código y triaje ágil',
        'Razonamiento artesanal · Auditoría profunda y síntesis precisa',
        'Codificación ágil equilibrada · Ingeniería UI y herramientas',
        'Matriz lógica · Verificación backend y razonamiento matemático',
        'Ranura reservada de panel auxiliar 2x3 · Tecla ciega anodizada',
      ],
      ['Doble núcleo|Ruta 512K|Descarga 1H', 'Búsqueda rápida|Triaje|Paralelo', 'Auditoría|Depuración|Redacción', 'UI Craft|Iteración|Herramientas', 'Algoritmos|Auditoría|Lógica', 'Reservado|Tecla ciega|AUX-06']
    ),
    fr: mkLocale(
      ['Non-métal', 'Gaz noble', 'Métal alcalin', 'Métal alcalino-terreux', 'Métalloïde', 'Halogène', 'Métal pauvre', 'Métal de transition', 'Série des lanthanides', 'Série des actinides'],
      'Arrêt|Min.|Bas|Moyen|Haut|Extra|Max',
      [
        'Groupe 1 Non-métal · Cœur agile à haut débit',
        'Groupe 14 Carbone · Synthèse profonde et architecture phare',
        'Groupe 18 Gaz noble · Multimodal faible latence et UI',
        'Groupe 18 Gaz noble · QA visuelle et précision équilibrée',
        'Série Élément Google · Cœur natif à long contexte',
      ],
      [
        'Groupe 1 · Non-métal · Raisonnement agile à haut débit',
        'Groupe 14 · Cœur carbone · Synthèse profonde phare',
        'Groupe 18 · Gaz noble · Multimodal lumineux faible latence',
        'Groupe 18 · Gaz noble · Précision équilibrée et sens visuel',
      ],
      ['Recherche rapide|512K parallèle|Faible latence', 'Raisonnement|Archi 512K|Code Pro', 'Code fluide|Multimodal|UI Craft', 'QA visuelle|Audit 512K|Précision', 'Raisonnement|Code|Contexte 512K'],
      [
        'Commutateur double cœur · Planificateur + décharge sur 1H',
        'Cœur ultra-rapide · Exploration de code et tri instantané',
        'Raisonnement d’orfèvre · Audit profond et synthèse nuancée',
        'Cœur de codage agile · Ingénierie UI rapide et outils',
        'Matrice logique · Vérification backend et mathématiques',
        'Emplacement réservé du pavé 2x3 · Touche aveugle anodisée',
      ],
      ['Double cœur|Route 512K|Décharge 1H', 'Recherche|Tri logs|Parallèle', 'Audit code|Débogage|Rédaction', 'UI Craft|Build rapide|Outils', 'Algorithmes|Audit|Logique', 'Réservé|Touche aveugle|AUX-06']
    ),
    de: mkLocale(
      ['Nichtmetall', 'Edelgas', 'Alkalimetall', 'Erdalkalimetall', 'Halbmetall', 'Halogen', 'Nachübergangsmetall', 'Übergangsmetall', 'Lanthanoid-Reihe', 'Actinoid-Reihe'],
      'Aus|Min.|Niedrig|Mittel|Hoch|Extra|Max',
      [
        'Gruppe 1 Nichtmetall · Flinker Hochdurchsatz-Rechenkern',
        'Gruppe 14 Kohlenstoff · Flaggschiff für Tiefensynthese & Architektur',
        'Gruppe 18 Edelgas · Multimodal mit geringer Latenz & UI-Design',
        'Gruppe 18 Edelgas · Visuelle QS & ausgewogene Präzision',
        'Google-Elementserie · Nativer Langkontext-Kern',
      ],
      [
        'Gruppe 1 · Nichtmetall · Flinkes Schlussfolgern mit hohem Durchsatz',
        'Gruppe 14 · Kohlenstoff-Kern · Flaggschiff-Tiefensynthese',
        'Gruppe 18 · Edelgas · Multimodal mit geringer Latenz',
        'Gruppe 18 · Edelgas · Ausgewogene Präzision & Sichtprüfung',
      ],
      ['Schnellsuche|512K Parallel|Geringe Latenz', 'Schlussfolgern|512K Arch.|Code Pro', 'Live-Coding|Multimodal|UI-Design', 'Sichtprüfung|512K Audit|Präzision', 'Schlussfolgern|Code-Gen|512K Kontext'],
      [
        'Dual-Core-Rastschalter · Planer-Kern + 1H-Auslagerung',
        'Subsekunden-Kern · Schnelle Code-Erkundung & Triage',
        'Flaggschiff-Analyse · Tiefes Code-Audit & feine Synthese',
        'Agiler Coding-Kern · Schnelle UI-Entwicklung & Tools',
        'Logik-Matrix-Kern · Backend-Gegenprüfung & Mathematik',
        'Reservierter 2x3-Makro-Slot · Eloxierte Blindtaste',
      ],
      ['Dual-Core|512K Route|1H-Offload', 'Schnellsuche|Log-Triage|Parallel', 'Code-Audit|Deep-Debug|Texte', 'UI-Design|Fast-Build|Tools', 'Algorithmen|Audit|Logikcheck', 'Reserviert|Blindtaste|AUX-06']
    ),
    tr: mkLocale(
      ['Ametal', 'Soygaz', 'Alkali Metal', 'Toprak Alkali Metal', 'Yarı Metal', 'Halojen', 'Geçiş Sonrası Metal', 'Geçiş Metali', 'Lantanit Serisi', 'Aktinit Serisi'],
      'Kapalı|Min|Düşük|Orta|Yüksek|Ekstra|Maks',
      [
        'Grup 1 Ametal · Çevik yüksek verimli akıl yürütme çekirdeği',
        'Grup 14 Karbon · Amiral gemisi derin sentez ve mimari',
        'Grup 18 Soygaz · Düşük gecikmeli çok modlu ve arayüz çekirdeği',
        'Grup 18 Soygaz · Görsel kalite kontrol ve dengeli hassasiyet',
        'Google Element Serisi · Yerel uzun bağlam çekirdeği',
      ],
      [
        'Grup 1 · Ametal · Çevik yüksek verimli akıl yürütme',
        'Grup 14 · Karbon çekirdeği · Amiral gemisi derin sentez',
        'Grup 18 · Soygaz · Düşük gecikmeli çok modlu yanıt',
        'Grup 18 · Soygaz · Dengeli hassasiyet ve görsel ustalık',
      ],
      ['Hızlı Arama|512K Paralel|Düşük Gecikme', 'Akıl Yürütme|512K Mimari|Kod Pro', 'Canlı Kod|Çok Modlu|Arayüz', 'Görsel KK|512K Denetim|Hassasiyet', 'Akıl Yürütme|Kod Üretimi|512K Bağlam'],
      [
        'Çift çekirdek mandal anahtarı · Planlayıcı + 1H hızlı aktarım',
        'Saniye altı ultra hızlı çekirdek · Hızlı kod tarama ve sınıflandırma',
        'Amiral gemisi derin analiz · Kapsamlı kod denetimi ve ince sentez',
        'Dengeli çevik kodlama çekirdeği · Hızlı arayüz ve araç kullanımı',
        'Mantık matrisi çekirdeği · Arka uç çapraz doğrulama ve matematik',
        '2x3 yardımcı tuş takımı ayrılmış yuva · Eloksal kör tuş',
      ],
      ['Çift Çekirdek|512K Rota|1H Aktarım', 'Hızlı Arama|Günlük Eleme|Paralel', 'Kod Denetimi|Derin Hata|Yazım', 'Arayüz|Hızlı Yapım|Araçlar', 'Algoritma|Denetim|Mantık', 'Ayrıldı|Kör Tuş|AUX-06']
    ),
  };

  function toZhTwElement(zhName) {
    return ZH_TW_EL_MAP[zhName] || zhName;
  }

  function getPack(lang) {
    return PACKS[lang] || PACKS.en;
  }

  function sliceRuntimeScript(lang) {
    var target = PACKS[lang] ? lang : 'en';
    if (target === 'en') {
      return '(function(g){var a={PACKS:{},toZhTwElement:function(z){return z;},getPack:function(){return null;}};g.__agPeriodicI18n9Loc=a;if(typeof window<"u")window.__agPeriodicI18n9Loc=a;})(typeof globalThis<"u"?globalThis:window);';
    }
    if (target === 'zh-CN') {
      var cnEff = JSON.stringify({ eff: PACKS['zh-CN'].eff });
      return '(function(g){var p=' + cnEff + ',a={PACKS:{"zh-CN":p},toZhTwElement:function(z){return z;},getPack:function(l){return l==="zh-CN"?p:null;}};g.__agPeriodicI18n9Loc=a;if(typeof window<"u")window.__agPeriodicI18n9Loc=a;})(typeof globalThis<"u"?globalThis:window);';
    }
    var p = PACKS[target];
    var flat = [
      GRP_K.map(function (k) { return p.groups[k]; }).join('|'),
      EFF_K.map(function (k) { return p.eff[k]; }).join('|'),
      EL_K.map(function (k) { return p.elTag[k]; }).join('|'),
      [1, 6, 10, 18].map(function (k) { return p.elLore[k]; }).join('|'),
      EL_K.map(function (k) { return p.elScenes[k].join('~'); }).join('|'),
      AUX_K.map(function (k) { return p.auxTag[k]; }).join('|'),
      AUX_K.map(function (k) { return p.auxScenes[k].join('~'); }).join('|'),
    ].join('\n');
    var esc = JSON.stringify(flat).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    var twPart = target === 'zh-TW'
      ? ',M={};' + JSON.stringify(ZH_TW_EL_PAIRS) + '.split(",").forEach(function(s){var c=Array.from(s);if(c[1])M[c[0]]=c[1];})'
      : ',M={}';
    return (
      '(function(g){var D=' + esc + '.split("\\n"),m=function(k,v){var o={};k.split(",").forEach(function(x,i){o[x]=v[i];});return o;},' +
      'eK="1,6,10,18,fallback",aK="orchestrator,flash,claude-opus,claude-sonnet,gpt-oss,blind",l4=D[3].split("|"),' +
      'P={groups:m("nonmetal,noble,alkali,alkaline,metalloid,halogen,post-transition,transition,lanthanoid,actinoid",D[0].split("|")),' +
      'eff:m("off,minimal,low,medium,high,xhigh,max",D[1].split("|")),elTag:m(eK,D[2].split("|")),elLore:{1:l4[0],6:l4[1],10:l4[2],18:l4[3]},' +
      'elScenes:m(eK,D[4].split("|").map(function(s){return s.split("~");})),auxTag:m(aK,D[5].split("|")),' +
      'auxScenes:m(aK,D[6].split("|").map(function(s){return s.split("~");}))}' + twPart + ',' +
      'L=' + JSON.stringify(target) + ',O={};O[L]=P;var A={PACKS:O,toZhTwElement:function(z){return M[z]||z;},getPack:function(l){return O[l]||null;}};' +
      'g.__agPeriodicI18n9Loc=A;if(typeof window<"u")window.__agPeriodicI18n9Loc=A;})(typeof globalThis<"u"?globalThis:window);'
    );
  }

  return Object.freeze({
    PACKS: PACKS,
    toZhTwElement: toZhTwElement,
    getPack: getPack,
    sliceRuntimeScript: sliceRuntimeScript,
  });
});
