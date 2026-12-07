# Histórico do racha de conta no DepGest

## Plano aprovado

- Manter uma única venda no PDV e registrar cada parte em dinheiro, Pix, débito ou crédito.
- Exibir cada parte no comprovante, no pedido, no Caixa e no Fluxo de Caixa, vinculada ao número da venda.
- Preservar a consulta de vendas anteriores e os fluxos de pagamento único, fiado e pedidos online.
- Registrar o estorno interno por meio de pagamento e devolver o estoque uma vez no cancelamento.
- Validar a migração com backup, o cálculo em centavos, o reenvio da mesma venda e os totais das telas.

## Já feito

- Revisão do checkout, da movimentação de caixa, dos relatórios e do cancelamento.
- Comparação com o pagamento dividido do MecOS Oficina e aprovação do plano.
- Em 06/12/2026, inclusão de **Rachar conta** em **PDV → Finalizar venda**. O operador pode dividir igualmente ou informar valores diferentes para cada parte, inclusive com meios repetidos.
- Migração do banco local com backup validado. Venda, baixa de estoque, pagamentos e lançamentos de caixa são gravados juntos. Repetir a mesma confirmação retorna a venda já gravada.
- Comprovante e detalhes do pedido exibem as partes e o troco aplicável. A sessão atual e o histórico do Caixa, assim como **Financeiro → Fluxo de Caixa**, mostram valor, meio e link para a venda em cada lançamento.
- O Caixa soma cada entrada ao seu meio e considera apenas o dinheiro líquido no saldo da gaveta. Os relatórios mantêm uma venda no total e distribuem sua receita pelos meios usados. O histórico do Caixa pode ser consultado com a gaveta fechada.
- O cancelamento integral preserva a venda no histórico, repõe o estoque uma vez e lança os estornos vinculados às partes originais.

## Validação local

- `node scripts/teste-racha.cjs` passou com SQLite nativo do Electron em um banco descartável. O teste cobre backup e migração de um banco anterior, pagamento único, fiado, pedido online local, racha de quatro partes, valores iguais e manuais, meios repetidos, troco, soma inválida, reenvio, falha simulada no Caixa, relatórios, histórico e cancelamento.
- A checagem de tipos do React e do Electron e a compilação de produção do Vite passaram.

## Operação e publicação

- A venda em racha exige caixa aberto. A devolução em dinheiro também exige uma sessão aberta.
- O DepGest registra os pagamentos e os estornos. O operador realiza as cobranças e devoluções pelos respectivos meios.
- A validação usou dados de teste. A conferência visual no PDV instalado e a impressão em equipamento físico ficam para a validação da versão que for distribuída. Nenhuma release foi publicada.
