# Diagramas de infraestructura cloud generados desde código o por LLM (estado a diciembre de 2026)

Nota de método: las afirmaciones bajo "Cited Findings" fueron comprobadas en esta sesión (2026-12-02) contra la fuente enlazada. Todo lo que procede solo de conocimiento previo del investigador y no pudo verificarse está en "Gaps", marcado como NO VERIFICADO. La API de GitHub no estaba disponible en la sesión, así que las fechas de último commit/release de la mayoría de repos no se pudieron obtener (las páginas HTML de GitHub no las mostraban).

## 1. Mermaid: architecture-beta, iconos, C4, layout (ELK), limitaciones, dónde se renderiza

### Takeaway
Mermaid sigue siendo el mínimo común denominador (texto, se renderiza en muchos sitios), pero su diagrama de arquitectura sigue en beta a finales de 2026, usa un layout force-directed (fcose, no ELK), solo trae 5 iconos por defecto, y los iconos cloud (packs de Iconify) exigen registrar el pack en el momento del render, por lo que no funcionan en renderizadores estáticos como GitHub.

### Cited Findings
- La documentación oficial titula la página "Architecture Diagrams Documentation (v11.1.0+)" y advierte que "Architecture diagrams are in beta" y que la sintaxis puede cambiar de forma incompatible antes de declararse estable. — [Mermaid docs](https://mermaid.js.org/syntax/architecture)
- Sintaxis: palabra clave `architecture-beta`; `group` (con icono y título, anidables con `in`), `service`, aristas entre lados (T/B/L/R) con flechas opcionales, y `junction` (división de hasta 4 vías). — [Mermaid docs](https://mermaid.js.org/syntax/architecture)
- Iconos por defecto: solo `cloud`, `database`, `disk`, `internet`, `server`. Se puede usar cualquier icono de iconify.design (se citan "200,000+ icons") registrando un icon pack; se referencian como `pack:nombre`, p. ej. `logos:aws-lambda`. — [Mermaid docs](https://mermaid.js.org/syntax/architecture)
- Layout: lo hace fcose (force-directed); las opciones de ajuste "pass through to the underlying fcose layout". Opciones añadidas después: `randomize` (v11.14.0), tuning de layout (v11.15.0), directiva `align` (v11.16.0). — [Mermaid docs](https://mermaid.js.org/syntax/architecture)
- Limitaciones documentadas: los IDs de grupo no pueden usarse en aristas (el modificador `{group}` solo aplica a servicios dentro de un grupo); los identificadores deben declararse antes de referenciarse; un `align` que contradiga la dirección de una arista hace que el layout no se renderice; hermanos pueden solaparse (issue conocido #6120, que el tuning no arregla); `randomize: false` no garantiza renders idénticos porque fcose usa `Math.random()` (hace falta `seed`); etiquetas largas de una sola palabra pueden no caber con `iconSize` pequeño. — [Mermaid docs](https://mermaid.js.org/syntax/architecture)
- Una guía de terceros (skill "mermaid-studio") afirma que los iconos de packs Iconify (`logos:aws-*`) requieren registro del pack en render y "do NOT work in static markdown renderers (GitHub, GitLab)". Fuente secundaria. — [mermaid-studio AWS reference](https://docs.userpilot.com/.cursor/skills/mermaid-studio/references/aws-architecture)
- Un issue de Mermaid señala que el set de iconos AWS disponible en Iconify es limitado y que los mantenedores no quisieron añadir todos los iconos en masa. — [mermaid-js/mermaid#6109](https://github.com/mermaid-js/mermaid/issues/6109)
- Problemas de icon packs en integradores: en Quarto los iconos por defecto funcionan pero no los del pack de Iconify; en Obsidian y Confluence hay peticiones abiertas para poder registrar icon packs. — [quarto-cli#13366](https://github.com/quarto-dev/quarto-cli/issues/13366); [Obsidian forum](https://forum.obsidian.md/t/support-fo-icon-pack-in-mermaid-diagrams-in-obsidian/102517); [Atlassian community](https://community.atlassian.com/forums/Confluence-questions/Does-Mermaid-diagram-viewer-support-registering-icons/qaq-p/3177533)
- Versiones recientes (la página de releases muestra día y mes sin año; se asume 2026): mermaid@12.4.1 (01 dic, fix de cuelgues con contenedores anidados en state/flowchart/ER/class); 12.4.0 (27 nov: nuevo layout "grid", layout "layered" en beta, keyword `agentflow`); 12.3.0 (03 nov: formas BPMN, animación de aristas en flowchart, elkjs empaquetado sube de 0.9.3 a 0.12.0); `@mermaid-js/layout-elk@1.0.2`. — [mermaid releases](https://github.com/mermaid-js/mermaid/releases)
- ELK en Mermaid es opt-in y el motor debe cargarse y registrarse (paquete `@mermaid-js/layout-elk`); aplica a flowcharts y otros tipos, no hay fuente que diga que aplique a architecture-beta. — [quarto discussion #13736](https://github.com/orgs/quarto-dev/discussions/13736); [EventCatalog docs](https://eventcatalog.dev/docs/development/components/diagram-syntax/mermaid)
- El elkjs 0.12.0 empaquetado está licenciado "EPL-2.0 OR GPL-3.0-or-later". — [mermaid releases](https://github.com/mermaid-js/mermaid/releases)

### Inferences
- Para stardust, el camino Mermaid más robusto y portable es `flowchart` con `subgraph` anidados (VPC/región/cluster) y, opcionalmente, ELK; `architecture-beta` da mejor aspecto "cloud" pero es beta, no determinista sin `seed`, y sus iconos cloud no se ven en GitHub.
- Como architecture-beta usa fcose, la calidad del layout con muchos grupos anidados es peor que la de un layout jerárquico (ELK); el issue #6120 de solapamiento lo confirma indirectamente.
- La serie 12.x con layouts "grid"/"layered" indica que Mermaid está activo y evolucionando en layout, pero no hay evidencia de que architecture haya salido de beta.

### Gaps
- No se verificó en esta sesión el estado de los diagramas C4 de Mermaid (NO VERIFICADO: históricamente marcados como experimentales y con sintaxis compatible con C4-PlantUML).
- No se verificó la lista de sitios con render nativo (NO VERIFICADO: GitHub, GitLab, Notion, Obsidian, VS Code vía extensión, y Claude renderizando Mermaid en artifacts); ni qué versión de Mermaid usa GitHub (relevante: si GitHub va por detrás, `architecture-beta` puede fallar allí).
- No se verificó la licencia de Mermaid (NO VERIFICADO: MIT).
- No se encontró confirmación de un pack oficial de iconos AWS/Azure/GCP completo para Mermaid; solo `logos:*` de Iconify (parcial).

## 2. D2 (Terrastruct): características, iconos, motores de layout, licencia de TALA, JS/WASM, madurez; comparación con Mermaid

### Takeaway
El cambio más relevante de 2026: TALA (el motor de layout de D2 pensado para diagramas de arquitectura) pasó a ser open source MPL-2.0 el 7 de septiembre de 2026 y viene incluido en D2 v0.9.0; D2 es ahora un proyecto independiente sin ánimo de lucro. Esto elimina la principal objeción de licencia para usar D2 en un proyecto OSS.

### Cited Findings
- "TALA is open source": publicado el 7 de septiembre de 2026 por Alexander Wang; TALA es "open-source under the same license as D2 (MPL-2.0)" y se incluye en D2 v0.9.0, usable con `--layout=tala`. — [d2lang.com blog](https://d2lang.com/blog/tala-is-open-source/)
- El mismo post enlaza a una entrada previa "D2 is non-profit" y el pie de página indica que D2 es un proyecto open source independiente con patrocinio fiscal de Hack Club. — [d2lang.com blog](https://d2lang.com/blog/tala-is-open-source/)
- Funciones mencionadas en el post: posicionamiento manual (coordenadas/tamaño, p. ej. top/left) con TALA resolviendo el enrutado; posicionamiento parcial (fijar algunos nodos y dejar el resto al motor); playground en play.d2lang.com que corre íntegramente en el cliente; repositorio de benchmarks frente a otros motores. — [d2lang.com blog](https://d2lang.com/blog/tala-is-open-source/)
- Limitaciones reconocidas de TALA: usa aleatoriedad (tres seeds por defecto), así que añadir un nodo puede cambiar todo el layout; maneja peor que Dagre o ELK los grafos tipo DAG; el tiempo de ejecución crece de forma no lineal con el tamaño. — [d2lang.com blog](https://d2lang.com/blog/tala-is-open-source/)
- Antes de esto TALA tenía licencias Personal y Enterprise y, sin licencia, renderizaba con marca de agua (fuente secundaria). — [blog.imseankim.com](https://blog.imseankim.com/?p=13364)
- Una fuente secundaria afirma que la empresa con ánimo de lucro detrás de D2 está cerrando y D2 continúa como proyecto independiente sin ánimo de lucro. Solo una fuente secundaria lo dice así. — [dailyaiworld.com](https://dailyaiworld.com/blogs/d2s-tala-layout-engine-goes-open-source-diagrams-code-meets)
- D2.js: paquete npm `@terrastruct/d2` que ejecuta D2 en navegador y Node vía WebAssembly, usando web workers; licencia MPL-2.0. — [README @terrastruct/d2](https://cdn.jsdelivr.net/npm/@terrastruct/d2@0.1.33/README.md)
- Existe un port a Rust, `d2-rs` (MPL-2.0), con paquete WASM de API equivalente a D2.js y soporte `--layout=tala`. — [docs.rs d2-rs](https://docs.rs/crate/d2-rs/0.1.5)

### Inferences
- Frente a Mermaid para arquitectura cloud: D2 ofrece contenedores anidados de primera clase y tres motores (dagre, ELK, TALA) ahora todos libres; Mermaid gana en ubicuidad de render nativo. Con D2.js/WASM, stardust puede renderizar D2 a SVG en servidor (Node) o dentro de un iframe/MCP App sin binario Go.
- La no-determinación de TALA (cambios globales al añadir un nodo) es un inconveniente para diffs visuales estado actual vs. planificado; ELK o posiciones fijadas serían más estables para ese caso.
- D2 sigue en 0.x (v0.9.0) y su gobernanza cambió en 2026 (empresa -> non-profit): riesgo de mantenimiento moderado, a vigilar.

### Gaps
- No se verificaron en esta sesión (NO VERIFICADO, conocimiento previo): iconos en D2 mediante `icon: <URL>` y la colección icons.terrastruct.com con iconos AWS/Azure/GCP; animaciones (`style.animated`, SVG animado multi-board con `--animate-interval`); tooltips/links; `layers`/`scenarios`/`steps`; temas y modo sketch; `vars` y `imports`.
- No se pudo obtener fecha de último commit ni estrellas de terrastruct/d2.
- No se encontró ningún sitio importante que renderice D2 de forma nativa (como GitHub hace con Mermaid); no verificado.
- Estado de D2 Studio (producto comercial) tras el cambio a non-profit: no encontrado.

## 3. Otras herramientas diagram-as-code y de dibujo: `diagrams` (mingrammer), Structurizr/C4/LikeC4, PlantUML con iconos cloud, Graphviz, Eraser, Cloudcraft, Brainboard, Excalidraw, draw.io (y sus servidores MCP), tldraw

### Takeaway
draw.io y Excalidraw tienen ya servidores MCP oficiales que renderizan diagramas inline en el chat mediante MCP Apps, lo que valida el patrón para stardust. LikeC4 destaca como opción "modelo + vistas" con componentes React y servidor MCP propio. `diagrams` de mingrammer sigue siendo muy popular pero produce imágenes estáticas vía Graphviz.

### Cited Findings
- mingrammer/diagrams: no archivado; licencia MIT; 42.8k estrellas; requiere Graphviz y Python 3.9+; proveedores: AWS, Azure, GCP, Kubernetes, Alibaba Cloud, Oracle Cloud, IBM, OpenStack, Firebase, DigitalOcean, Elastic, Outscale, On-Premises, Generic, Programming, SaaS, C4; el playground exporta PNG, SVG y JPEG. El repo no aborda la licencia de los iconos de proveedores. — [mingrammer/diagrams](https://github.com/mingrammer/diagrams)
- draw.io MCP oficial (jgraph/drawio-mcp) en varias formas: (a) "MCP App Server" alojado en mcp.draw.io, que se añade como conector en Claude o como servidor remoto y renderiza diagramas inline en el chat (se listan Claude, ChatGPT, VS Code y Cursor como hosts); (b) imagen Docker autoalojada `jgraph/drawio-mcp` con endpoint Streamable HTTP en el puerto 3001; (c) "MCP Tool Server" `npx @drawio/mcp` por stdio, que abre el diagrama en el editor draw.io en una pestaña; (d) plugins para Claude Code, Codex y Copilot CLI que escriben ficheros `.drawio` locales. — [drawio.com/mcp](https://www.drawio.com/mcp/); [draw.io docs](https://www.drawio.com/docs/manual/generate/drawio-mcp-server/); [jgraph/drawio-mcp](https://github.com/jgraph/drawio-mcp); [Docker Hub](https://hub.docker.com/r/jgraph/drawio-mcp); [@drawio/mcp README](https://cdn.jsdelivr.net/npm/@drawio/mcp@1.5.0/README.md)
- Existen servidores draw.io MCP no oficiales (lgazo/drawio-mcp-server, next-ai-draw-io). — [lgazo/drawio-mcp-server](https://github.com/lgazo/drawio-mcp-server)
- Excalidraw MCP oficial (excalidraw/excalidraw-mcp): MCP App que transmite (streaming) un diagrama dibujado a mano inline en el chat, con control de cámara y edición a pantalla completa; herramientas `read_me` (carga la referencia del formato de elementos) y `create_view`; listado como conector de Claude; instalable en Claude Desktop con un fichero `.mcpb`. — [Claude connectors: Excalidraw](https://claude.com/connectors/excalidraw-app-demo); [excalidraw/excalidraw-mcp (docs mirror)](https://docsearch.algolia.com/mcp/docs/repo/excalidraw/excalidraw-mcp); [dev.classmethod.jp](https://dev.classmethod.jp/en/articles/excalidraw-mcp-claude-code/)
- Hay servidores Excalidraw comunitarios distintos del oficial (yctimlin/mcp_excalidraw, debu-sinha/excalidraw-mcp-server). — [yctimlin/mcp_excalidraw README](https://cdn.jsdelivr.net/gh/yctimlin/mcp_excalidraw@main/README.md)
- LikeC4: el paquete npm `likec4` incluye servicios de lenguaje, componentes React, plugin de Vite y CLI; `codegen react` genera componentes React; `@likec4/diagram` hace el render (versiones 1.55.0 a 1.59.3 vistas en jsDelivr); vistas dinámicas con modo "walkthrough"; build estático a un único HTML embebible; generación de Webcomponents. — [npm likec4](https://npmjs.com/package/likec4); [@likec4/diagram README](https://cdn.jsdelivr.net/npm/@likec4/diagram@1.59.3/README.md)
- LikeC4 incluye servidor MCP que expone el modelo a LLMs: `likec4 mcp` por stdio o HTTP (puerto 33335), y paquete `@likec4/mcp` vía npx con `LIKEC4_WORKSPACE`. — [mcp.so mcp-likec4](https://mcp.so/servers/mcp-likec4); [npm likec4](https://npmjs.com/package/likec4)
- Structurizr documenta "dynamic views" en su UI. — [Structurizr docs](https://docs.structurizr.com/ui/diagrams/dynamic-view)
- AWS mantiene `awslabs/aws-icons-for-plantuml` (iconos AWS para PlantUML). — [awslabs/aws-icons-for-plantuml](https://github.com/awslabs/aws-icons-for-plantuml)

### Inferences
- El patrón "tool devuelve un recurso ui:// que pinta el diagrama inline" ya está en producción en dos herramientas de diagramas de referencia (draw.io, Excalidraw); stardust puede seguirlo con un visor propio.
- Excalidraw/draw.io/tldraw son lienzos de dibujo libre: buenos para edición humana, peores como proyección determinista del estado IaC (no tienen modelo de recursos ni layout automático jerárquico propio). draw.io como formato de exportación editable sí es valioso (terravision ya exporta a draw.io).
- LikeC4 es la opción más cercana a "modelo declarativo + vistas interactivas en React + MCP", pero su modelo es C4 (software), no recursos cloud; requeriría mapear recursos a elementos/deployment nodes.

### Gaps
- Sin verificar en esta sesión (NO VERIFICADO, conocimiento previo): licencia de LikeC4 (MIT), su modelo de despliegue (`deployment`), y que usa React Flow + Graphviz/ELK para layout; licencia Apache-2.0 de Structurizr y la consolidación de sus repos; PlantUML (multi-licencia GPL/LGPL/Apache/EPL/MIT, requiere Java + Graphviz salvo layout Smetana; stdlib con iconos AWS/Azure/GCP/K8s y C4-PlantUML); Graphviz (EPL, layout `dot` con clusters; WASM vía `@hpcc-js/wasm`).
- Eraser.io (diagram-as-code propietario con iconos cloud, API y generación por IA), Cloudcraft (propiedad de Datadog, diagramas AWS/Azure en vivo, SaaS propietario) y Brainboard (SaaS propietario de diseño visual que genera Terraform): no investigados en esta sesión; no se encontraron fuentes sobre su estado/precios/MCP en 2026.
- tldraw: no se encontró información sobre un MCP App de tldraw; licencia NO VERIFICADA (el SDK de tldraw usa una licencia propia que exige clave/licencia comercial para producción, no es OSI).
- Licencias de Excalidraw (MIT) y draw.io (Apache-2.0, con restricciones añadidas en años recientes) NO VERIFICADAS.
- No se obtuvo fecha de última release de mingrammer/diagrams.

## 4. Herramientas que generan diagramas desde IaC/estado y su estado de mantenimiento

### Takeaway
El panorama OSS de "Terraform a diagrama" está en gran parte estancado o abandonado; la excepción clara es TerraVision (AGPL-3.0), que en 2026 cubre AWS/GCP/Azure, exporta PNG/SVG/draw.io/HTML interactivo e incluye servidor MCP. Terramaid (Terraform a Mermaid) aparece archivado desde julio de 2026 y Pluralith no muestra actividad desde 2023.

### Cited Findings
- TerraVision (patrickchugh/terravision): sin aviso de archivado; licencia AGPL-3.0; 1.7k estrellas; 1,117 commits; soporta AWS (427 tipos de recurso), Google Cloud (267) y Azure (263); entrada: código Terraform (directorio local o repo Git público, `--varfile`), derivado de `terraform plan`, Terraform 1.x u OpenTofu, soporta Terragrunt, y también ficheros de grafo JSON `.tvg.json` sin Terraform; salida: PNG, SVG, draw.io editable y HTML interactivo (comando `visualise`); no menciona Mermaid. — [patrickchugh/terravision](https://github.com/patrickchugh/terravision)
- TerraVision incluye funciones de IA: servidor MCP (`terravision mcp`), generación de diagramas desde descripciones en lenguaje natural dentro de Claude/ChatGPT/Codex/Copilot/Cursor, generación de Terraform desde un diagrama, anotaciones de flujo con Ollama o Bedrock, plugin de Claude Code y un agent skill. — [patrickchugh/terravision](https://github.com/patrickchugh/terravision)
- TerraVision en PyPI: versión 0.11.0 listada; flujo con plan JSON pregenerado sin credenciales cloud. — [PyPI terravision](https://pypi.org/project/terravision/)
- Terramaid (RoseSecurity/Terramaid): "archived by the owner on Jul 15, 2026. It is now read-only"; Apache-2.0; genera Mermaid (`flowchart` por defecto, dirección TD, subgraph "Terraform") desde un directorio Terraform o un plan (`-p`). La página consultada muestra 12 estrellas con 1,010 commits, cifra de estrellas anómalamente baja que conviene reverificar (podría ser un artefacto de la captura). — [RoseSecurity/Terramaid](https://github.com/RoseSecurity/Terramaid)
- InfraMap (cycloidio/inframap): sin aviso de archivado; MIT; 2.1k estrellas; 312 commits; lee tfstate o HCL; lógica específica para AWS, Google, Azure, OpenStack y FlexibleEngine (agrupación en AWS marcada WIP; IAM no soportado); salida DOT para Graphviz (PNG) o texto con graph-easy. — [cycloidio/inframap](https://github.com/cycloidio/inframap)
- Rover (im2nguyen/rover): sin aviso de archivado; MIT; 3.4k estrellas; solo 156 commits; los enlaces de instalación apuntan a v0.3.2; genera un plan, y sirve una visualización interactiva en el puerto 9000, con exportación estática o SVG. — [im2nguyen/rover](https://github.com/im2nguyen/rover)
- Pluralith: el repo pluralith-cli sigue etiquetado como Alpha y muestra última actualización en julio de 2023; no hay anuncio formal de cierre; una reseña antigua ya preguntaba "Still alive?". — [Pluralith/pluralith-cli](https://github.com/Pluralith/pluralith-cli); [Medium review](https://medium.com/@alexandre_43174/best-tools-to-visualize-terraform-and-track-infrastructure-changes-828768cc5114)
- Contexto del ecosistema: Terraformer (GoogleCloudPlatform) está archivado según un post de abril de 2026. — [3h4x.github.io](https://3h4x.github.io/tech/2026/04/22/terraformer)
- Roundups recientes de referencia (no detallan mantenimiento): Spacelift "Terraform visualization" y phoenixNAP "8 Terraform Visualization Tools Reviewed". — [Spacelift](https://spacelift.io/blog/terraform-visualization); [phoenixNAP](https://phoenixnap.com/kb/terraform-visualization)
- En las búsquedas aparecieron proyectos nuevos menores (sin evaluar): `terraform-viz` en PyPI, `joachimdalen/terraform-plan-visualizer`, `manimovassagh/infragraph`. — [PyPI terraform-viz](https://pypi.org/project/terraform-viz/0.2.0/); [terraform-plan-visualizer](https://github.com/joachimdalen/terraform-plan-visualizer); [infragraph](https://awesome.ecosyste.ms/projects/github.com%2Fmanimovassagh%2Finfragraph)

### Inferences
- Pluralith debe tratarse como abandonado de facto (sin actividad pública desde 2023, aún "Alpha").
- Rover e InfraMap: no archivados, pero el bajo número de commits y la ausencia de releases visibles sugieren mantenimiento mínimo; no se pudo confirmar con fechas.
- TerraVision es el competidor/referente más directo de la función de diagramas de stardust (incluido MCP). Su licencia AGPL-3.0 dificulta embeberlo como librería en un proyecto con licencia permisiva; se puede invocar como proceso externo o tomarlo como referencia de diseño.
- Hay un hueco real: ninguna herramienta OSS mantenida encontrada ofrece diff visual plan-vs-estado con indicadores de estado en vivo y multicloud; Rover y Pluralith eran las más cercanas al diff de plan.
- Con Terramaid archivado, generar Mermaid desde el grafo de recursos es algo que stardust tendría que implementar por sí mismo (es sencillo: nodos + subgraphs).

### Gaps
- Fechas de último commit de InfraMap, Rover, TerraVision: no obtenidas (API de GitHub no disponible).
- No investigados en esta sesión (NO VERIFICADO): Terraform Visual (hieven/terraform-visual; se cree sin mantenimiento desde hace años), blast-radius (abandonado), `terraform graph` nativo (DOT), Pulumi (`pulumi stack graph` exporta DOT; Pulumi Cloud tiene vista de grafo de recursos propietaria), Crossplane/Komoplane (komodorio/komoplane, UI de exploración de recursos Crossplane; estado desconocido), AWS Infrastructure Composer (antes Application Composer; visual, ligado a CloudFormation/SAM, propietario), `awslabs/diagram-as-code`, Azure Resource Visualizer / Bicep visualizer, GCP Application Design Center, Firefly, Hava, Cloudviz.
- La anomalía de 12 estrellas en Terramaid necesita reverificación antes de citarla.

## 5. Opciones web interactivas para un visor propio (React Flow/xyflow, Cytoscape.js, ELK.js) e iconos oficiales AWS/Azure/GCP con sus términos de redistribución

### Takeaway
React Flow (MIT) + ELK.js (EPL-2.0, ahora también GPL-3.0-or-later) es la combinación documentada para nodos anidados con layout automático; Dagre no sirve bien para sub-flujos. Los iconos oficiales de los tres clouds no son open source: su uso en diagramas está permitido, pero la redistribución empaquetada en un repo OSS es legalmente ambigua (Azure la limita explícitamente al "uso permitido"; AWS otorga una licencia revocable y no sublicenciable; los términos de GCP no se pudieron localizar).

### Cited Findings
- React Flow: "open-source MIT-licensed software"; React Flow y Svelte Flow son MIT. La suscripción a React Flow Pro permite quitar la atribución de los flujos. — [reactflow.dev/attribution](https://reactflow.dev/attribution); [xyflow/xyflow](https://github.com/xyflow/xyflow); [React Flow Pro](https://reactflow.dev/pro)
- Guía de layout de React Flow: ELK soporta tamaños dinámicos de nodo, layout de sub-flujos y enrutado de aristas; Dagre tiene un issue abierto que le impide maquetar bien sub-flujos cuando hay nodos del sub-flujo conectados con nodos de fuera. — [reactflow.dev layouting](https://reactflow.dev/learn/layouting/layouting)
- elkjs: licencia EPL-2.0 (versión 0.9.3 en jsDelivr); la versión 0.12.0 es "EPL-2.0 OR GPL-3.0-or-later" según las notas de release de Mermaid; el proyecto Eclipse Layout Kernel lista una "2026.07 Restructuring Review: Add GPLv3 as secondary license". — [jsDelivr elkjs](https://www.jsdelivr.com/package/npm/elkjs); [mermaid releases](https://github.com/mermaid-js/mermaid/releases); [Eclipse ELK governance](https://projects.eclipse.org/projects/modeling.elk/governance)
- Mermaid architecture usa fcose (extensión de layout de Cytoscape) para el layout, lo que evidencia el uso de la pila Cytoscape para este tipo de diagramas. — [Mermaid docs](https://mermaid.js.org/syntax/architecture)
- AWS Architecture Icons: "We allow customers and partners to use these toolkits and assets to create architecture diagrams"; también pueden ponerse en whitepapers, presentaciones, datasheets y pósters. — [aws.amazon.com/architecture/icons](https://aws.amazon.com/architecture/icons)
- La licencia general AWS Intellectual Property License concede una licencia "limited, royalty-free, revocable, non-exclusive, non-sublicensable, non-transferrable" para copiar y usar el AWS Content; parte del contenido puede ir bajo licencia separada (p. ej. Apache 2.0). — [AWS IP License](https://aws.amazon.com/legal/aws-ip-license-terms)
- Azure architecture icons: Microsoft permite su uso en "architectural diagrams, training materials, or documentation"; "You may copy, distribute, and display the icons only for the permitted use unless granted explicit permission by Microsoft"; Microsoft se reserva los demás derechos. Guía de uso: no recortar, voltear, rotar ni distorsionar; no usar iconos de producto Microsoft para representar un producto propio. Se distribuyen como SVG. — [Microsoft Learn: Azure icons](https://learn.microsoft.com/en-us/azure/architecture/icons/)
- En un issue, un mantenedor de herramienta preguntó si los términos impedían empaquetar los iconos en herramientas de diagramación; Microsoft respondió que había actualizado los términos para eliminar el requisito de que los iconos se usaran en diagramas de Azure. — [MicrosoftDocs/architecture-center#2251](https://github.com/MicrosoftDocs/architecture-center/issues/2251)
- Google Cloud: la biblioteca oficial está en cloud.google.com/icons; Google actualizó su iconografía de producto a principios de 2025. Un PDF de iconos de septiembre de 2025 en services.google.com está marcado "Proprietary & Confidential". Copias antiguas no oficiales de los decks decían que los iconos podían usarse libremente para referenciar la tecnología de Google en libros o diagramas de arquitectura. — [cloud.google.com/icons](https://cloud.google.com/icons); [PDF product icons](https://services.google.com/fh/files/misc/google-cloud-product-icons.pdf); [SlideShare (copia antigua)](https://www.slideshare.net/slideshow/google-cloud-official-icons-and-solution-architecturespptx/259825728)
- Precedente de redistribución: AWS publica sus iconos en `awslabs/aws-icons-for-plantuml`, y mingrammer/diagrams (MIT) redistribuye iconos de múltiples proveedores sin abordar su licencia en el README. — [awslabs/aws-icons-for-plantuml](https://github.com/awslabs/aws-icons-for-plantuml); [mingrammer/diagrams](https://github.com/mingrammer/diagrams)

### Inferences
- Ningún set oficial tiene licencia OSI; un proyecto OSS prudente debería (a) no incluir los SVG en el repo y descargarlos en build/primer uso desde la fuente oficial, o (b) incluirlos sin modificar con aviso de marcas y términos del proveedor, o (c) usar por defecto iconos genéricos/Iconify con licencias claras y ofrecer los packs oficiales como plugin opcional. Conviene revisión legal; lo anterior no es asesoría jurídica.
- La regla de Azure de no modificar iconos choca con superponer badges de estado sobre el propio glifo; los indicadores de estado/escala deben ir fuera del icono (en el nodo contenedor).
- EPL-2.0 de elkjs es copyleft débil a nivel de fichero: usarlo como dependencia sin modificar es compatible con un proyecto MIT/Apache.
- Para diff y estado en vivo, un visor React Flow con nodos custom (icono + badge + contador de réplicas) y layout ELK precomputado es más adecuado que SVG estático de Mermaid/D2, porque permite actualizar nodos sin recalcular el layout.

### Gaps
- Términos vigentes de los iconos de Google Cloud: la página cloud.google.com/icons no pudo leerse (contenido truncado); sin texto de licencia verificado.
- No se leyó el PDF/README de términos dentro del zip de AWS Architecture Icons ni el PDF de términos de Azure; no se confirmó si hay cláusulas específicas sobre empaquetado en software.
- Cytoscape.js: licencia (NO VERIFICADO: MIT), soporte de nodos compuestos y extensiones (fcose, elk, dagre) no verificados en esta sesión.
- Texto exacto y vigente de la política de atribución de React Flow para uso comercial/OSS: no leído directamente (una versión antigua permitía ocultarla en usos no comerciales).
- Alternativas no investigadas: AntV X6/G6, Sprotty, JointJS, Svelte Flow, GoJS (comercial).
- Licencias de los packs Iconify con logos cloud (`logos`, etc.): no verificadas.

## 6. Cómo mostrar un diagrama interactivo dentro de un chat de agente: MCP Apps (ui://), Claude Artifacts, HTML

### Takeaway
MCP Apps es una extensión oficial de MCP, estable desde la especificación 2026-01-26, con soporte en Claude (web y desktop), ChatGPT, VS Code, Goose y otros. Es el mecanismo estándar para que el servidor MCP de stardust devuelva un visor de diagrama interactivo inline, manteniendo un fallback de texto (Mermaid) para clientes sin soporte.

### Cited Findings
- "MCP Apps are now live as an official MCP extension" (anunciado el 26 de enero de 2026; propuesto en noviembre de 2025); es la primera extensión oficial y se presenta como lista para producción. — [MCP blog 2026-01-26](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/)
- Funcionamiento: la tool declara un recurso UI en `_meta.ui.resourceUri`; el recurso se sirve con esquema `ui://` y contiene HTML/JS empaquetado; el host lo carga en un iframe con sandbox; UI y host se comunican bidireccionalmente con JSON-RPC sobre `postMessage`. — [MCP blog 2026-01-26](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/)
- Seguridad: iframes con permisos restringidos; plantillas HTML predeclaradas que el host puede revisar; mensajes JSON-RPC auditables; el host puede exigir consentimiento del usuario para llamadas a tools iniciadas por la UI. — [MCP blog 2026-01-26](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/)
- Recursos externos: hay que declarar `_meta.ui.csp.resourceDomains` en los metadatos del recurso UI. La extensión es opcional y se negocia por capability negotiation. — [TanStack AI docs: MCP Apps](https://tanstack.com/ai/v0/docs/mcp/apps)
- SDK: `@modelcontextprotocol/ext-apps` (clase `App`; hooks React en `@modelcontextprotocol/ext-apps/react` como `useApp`, `useHostStyles`); licencia Apache 2.0; paquetes 2.x con protocolo de cable sin cambios respecto a 1.x; plantillas de inicio en React, Vue, Svelte, Preact, Solid y Vanilla JS; ejemplos Python (qr-server, say-server). — [modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps)
- Estado de la especificación según el repo: "2026-01-26: Stable"; "Draft: Development". — [modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps)
- Clientes al lanzamiento: Claude (web y desktop, disponible), Goose (disponible), VS Code (Insiders), ChatGPT (despliegue desde esa semana). Matriz actual del repo: ChatGPT, Claude, VS Code, Goose, Postman, MCPJam, mcp-use, Alpic Playground ("host support varies"). — [MCP blog 2026-01-26](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/); [modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps)
- Una fuente secundaria (issue de pydantic-ai) cita además como hosts a VS Code GitHub Copilot, Microsoft 365 Copilot, Cursor, Archestra.AI y PostHog Code, y describe la extensión como "Final" e incluida en la release candidate de la especificación 2026-07-28. Sin verificar contra el sitio oficial. — [pydantic-ai#6613](https://github.com/pydantic/pydantic-ai/issues/6613)
- El SDK de Python define `EXTENSION_ID = 'io.modelcontextprotocol/ui'` y recomienda que una tool con UI siga devolviendo texto útil a clientes que no negociaron Apps. — [MCP Python SDK](https://py.sdk.modelcontextprotocol.io/api/mcp/server/apps/)
- Relación con predecesores: MCP Apps estandariza patrones de MCP-UI y del OpenAI Apps SDK; MCP-UI sigue activo y sus SDK soportan los patrones de MCP Apps. — [MCP blog 2026-01-26](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/)
- SEP de origen: SEP-1865 "MCP Apps: Interactive User Interfaces for MCP". — [modelcontextprotocol.io SEP-1865](https://modelcontextprotocol.io/community/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp)
- Thoughtworks Technology Radar incluye MCP Apps como entrada de plataforma. — [Thoughtworks Radar](https://www.thoughtworks.com/en-au/radar/platforms/mcp-apps)
- Ejemplos del repo cercanos a diagramas: Three.js, mapa CesiumJS, System Monitor (métricas en tiempo real), Wiki Explorer (visualización de grafo de enlaces); Excalidraw aparece como demo "built with MCP Apps, running in Claude". — [modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps)
- Casos reales de diagramas inline vía MCP Apps: draw.io (mcp.draw.io) y Excalidraw. — [drawio.com/mcp](https://www.drawio.com/mcp/); [Claude connectors: Excalidraw](https://claude.com/connectors/excalidraw-app-demo)

### Inferences
- Diseño recomendado para stardust: una tool `show_diagram`/`plan_diff` que devuelve (1) `structuredContent` con el grafo (nodos, grupos, aristas, estado, diff), (2) texto Mermaid como fallback universal, y (3) `_meta.ui.resourceUri` apuntando a un `ui://stardust/diagram` con un bundle HTML único (React Flow + ELK + iconos inline). El mismo bundle sirve como página de navegador independiente.
- Como el iframe tiene CSP estricta, los iconos e imágenes deben ir embebidos en el bundle o sus dominios declarados en `resourceDomains`; esto interactúa con la cuestión de licencias de iconos (embeber = redistribuir).
- El canal JSON-RPC bidireccional permite estado en vivo (la UI llama a tools del servidor para refrescar estado/escala) sin intervención del modelo, similar al ejemplo System Monitor.
- Clientes solo-terminal (CLIs de agentes) no pintan iframes: el fallback Mermaid/SVG/URL local sigue siendo imprescindible.

### Gaps
- Estado exacto de la especificación MCP 2026-07-28 y si MCP Apps quedó incorporada al framework de extensiones: fuentes secundarias discrepantes, no verificado en modelcontextprotocol.io.
- Soporte de MCP Apps en Cursor, Claude Code (terminal) y otros CLIs: no confirmado con fuente primaria.
- Claude Artifacts (HTML/React/SVG/Mermaid renderizados por el propio modelo) como alternativa sin MCP Apps: no se buscó documentación en esta sesión; NO VERIFICADO.
- Límites de tamaño del recurso `ui://` y comportamiento de streaming parcial de argumentos de tool en cada host: no investigado.

## 7. Qué formatos generan los LLM con más fiabilidad (sin errores de sintaxis)

### Takeaway
No se encontró ningún benchmark comparativo Mermaid vs. D2 vs. PlantUML. La evidencia disponible (casi toda sobre Mermaid) indica que la generación directa de DSL de diagramas falla con frecuencia apreciable y que un bucle de validación determinista + reparación mejora mucho el resultado; la consecuencia de diseño es que el LLM debería producir un spec estructurado (JSON validado por esquema) y que el código genere el DSL.

### Cited Findings
- Paper de NeurIPS 2026 "Documentation Helps, But Gaps Remain: Diagnosing LLM Generation for Evolving Diagram DSLs": presenta DIAGRAM-FAIL-BENCH, 630 tareas Mermaid en 21 tipos de diagrama, con objetivos de sintaxis obsoleta, comprobaciones deterministas y checkpoints semánticos. La documentación mejora la renderizabilidad, pero "outputs may render while violating task-critical structural constraints". — [NeurIPS 2026](https://neurips.cc/virtual/2026/173008)
- Mismo paper: en tres familias de modelos, la reparación con feedback de ejecución cierra buena parte de la brecha y su método RA-RAG (recuperación por facetas + contratos de sintaxis + validación determinista + diagnóstico estructurado) mejora más. En una prueba con agente de código sobre 70 tareas, iterar con un verificador de caja negra subió el éxito ejecutable del 51.43% al 60.00%; la referencia RA-RAG alcanzó el 95.71% (los autores advierten que esta comparación cambia modelo y harness: es descriptiva, no causal). — [NeurIPS 2026](https://neurips.cc/virtual/2026/173008)
- MermaidSeqBench (arXiv 2511.14967): 132 muestras de NL a diagramas de secuencia Mermaid, evaluadas con LLM-juez en corrección de sintaxis, activaciones, manejo de errores y usabilidad; los autores señalan una grave falta de benchmarks o datasets públicos previos para esto. — [arXiv 2511.14967](https://arxiv.org/abs/2511.14967)
- Estudio antiguo y pequeño de imagen a UML (PlantUML): GPT-4V sin errores de sintaxis en 36 generaciones; los modelos Gemini tenían problemas con la notación de relaciones entre clases. — [arXiv 2404.11376](https://arxiv.org/pdf/2404.11376)
- El MCP oficial de Excalidraw incluye una tool `read_me` que carga la referencia del formato de elementos antes de dibujar, es decir, inyecta documentación del formato en contexto como mitigación. — [excalidraw-mcp (docs mirror)](https://docsearch.algolia.com/mcp/docs/repo/excalidraw/excalidraw-mcp)

### Inferences
- Los DSL que evolucionan (Mermaid con tipos beta como `architecture-beta`) son los más propensos a sintaxis obsoleta o alucinada: los datos de entrenamiento mezclan versiones. `flowchart` clásico de Mermaid es probablemente lo más fiable por volumen de ejemplos; `architecture-beta` y D2 tienen mucha menos presencia en datos de entrenamiento (inferencia, sin benchmark).
- Para stardust: el LLM no debería escribir el DSL del diagrama. El diagrama debe derivarse de forma determinista del spec declarativo / estado IaC (que ya es la fuente de verdad), y los renderers (Mermaid, D2, visor React Flow) ser backends de código. Así la tasa de error de sintaxis es cero por construcción.
- Si se permite al LLM generar diagramas libres, hay que validar con el parser real (`mermaid.parse`, compilación D2 vía WASM) y devolver el error para reparación; la evidencia del paper respalda este bucle.

### Gaps
- No existe (o no se encontró) benchmark head-to-head de tasas de error de sintaxis entre Mermaid, D2, PlantUML, Graphviz DOT y JSON estructurado.
- El abstract del paper de NeurIPS no nombra los modelos ni da tasas por modelo.
- No hay datos sobre fiabilidad de LLMs generando D2 específicamente, ni `architecture-beta`.
- No se encontraron datos cuantitativos sobre la fiabilidad de generar JSON de React Flow / Excalidraw / XML de draw.io.
